/**
 * Stats aggregation module
 * Handles building aggregated statistics from event logs
 * Smart enough to skip data that's already been processed
 */

import { didFail, failed, failedIf } from './load-failed.js';
import { log } from '../log.js';
import { deleteInBatches } from './bounded-delete.js';
import { getTimezoneOffsetSQL } from '../timezone.js';

/** Per-run delete ceilings, sized against D1's ~100k/day row-write cap.
 *  These run in the SAME nightly job as event_logs and server_stats retention,
 *  so they share one allowance rather than each having their own: 1,500 rows x
 *  ~5 writes (4 indexes + the row) = ~7.5k each. Combined across all four
 *  retention deletes that is ~44k, leaving over half the day for live logging. */
const VOICE_SESSION_DELETE_BUDGET = 1500;
const HOURLY_AGGREGATE_DELETE_BUDGET = 1500;

/** Hourly rows are pruned after 30 days; the daily rollups are kept. Reads use
 *  hourly rows for the last HOURLY_FULL_DAYS days (exact local-day alignment)
 *  and daily rows before that, so 60d/90d views are not empty past a month.
 *  The cutoff is a UTC midnight, so no day is counted from both sources. */
const HOURLY_FULL_DAYS = 28;

/** Rows of `columns` from aggregated_stats, hourly recent + daily older, inside
 *  the `period_start >= datetime('now', ?)` window. Binds four values:
 *  guildId, timeRange, guildId, timeRange. `dateExpr` adds a `date` column;
 *  daily rows are labelled by their UTC day (they cover whole UTC days). */
function rollupRows(columns: string, tzOffset: string | null = null) {
	const hourlyDate =
		tzOffset === null ? '' : `date(datetime(period_start, '${tzOffset}')) as date, `;
	const dailyDate = tzOffset === null ? '' : 'date(period_start) as date, ';
	return `(
      SELECT ${hourlyDate}${columns} FROM aggregated_stats
      WHERE guild_id = ? AND period_type = 'hourly'
        AND period_start >= datetime('now', ?)
        AND period_start >= date('now', '-${HOURLY_FULL_DAYS} days')
      UNION ALL
      SELECT ${dailyDate}${columns} FROM aggregated_stats
      WHERE guild_id = ? AND period_type = 'daily'
        AND period_start >= datetime('now', ?)
        AND period_start < date('now', '-${HOURLY_FULL_DAYS} days')
    )`;
}

const HOURLY_REPAIR_DAYS = 7;
const DAILY_REPAIR_DAYS = 14;
const HOURLY_BOOTSTRAP_MAX_DAYS = 14;

function toSqlDateTime(value: string | Date = new Date()) {
	if (typeof value === 'string') {
		return value
			.replace('T', ' ')
			.replace(/\.\d+Z$/, '')
			.replace(/Z$/, '');
	}

	return value.toISOString().slice(0, 19).replace('T', ' ');
}

function getPeriodRange(period, fallbackDays = 30) {
	if (period === '24h') {
		return { days: 1, timeRange: '-1 day' };
	}

	const match = typeof period === 'string' ? period.match(/^(\d+)d$/) : null;
	const parsedDays = match ? Number.parseInt(match[1], 10) : Number.NaN;
	const days = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : fallbackDays;

	return {
		days,
		timeRange: `-${days} days`,
	};
}

/**
 * @typedef {Object} AggregationResult
 * @property {boolean} success
 * @property {number} periodsProcessed - Number of periods that were aggregated
 * @property {number} eventsProcessed - Number of events processed
 * @property {string} [error]
 */

/**
 * Get the processing checkpoint for a guild
 * @param {D1Database} db
 * @param {string} guildId
 * @param {string} checkpointType - 'hourly', 'daily', 'voice_sessions'
 * @returns {Promise<{lastEventId: number, lastProcessedAt: string|null}>}
 */
async function getCheckpoint(db, guildId, checkpointType) {
	try {
		const result = await db
			.prepare(
				`
      SELECT last_processed_event_id, last_processed_at
      FROM stats_processing_checkpoint
      WHERE guild_id = ? AND checkpoint_type = ?
    `
			)
			.bind(guildId, checkpointType)
			.first();

		return {
			lastEventId: result?.last_processed_event_id || 0,
			lastProcessedAt: result?.last_processed_at || null,
		};
	} catch {
		return { lastEventId: 0, lastProcessedAt: null };
	}
}

/**
 * Update the processing checkpoint
 * @param {D1Database} db
 * @param {string} guildId
 * @param {string} checkpointType
 * @param {number} lastEventId
 */
async function updateCheckpoint(db, guildId, checkpointType, lastEventId) {
	await db
		.prepare(
			`
    INSERT INTO stats_processing_checkpoint (guild_id, checkpoint_type, last_processed_event_id, last_processed_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(guild_id, checkpoint_type) 
    DO UPDATE SET last_processed_event_id = ?, last_processed_at = datetime('now')
  `
		)
		.bind(guildId, checkpointType, lastEventId, lastEventId)
		.run();
}

async function getOpenVoiceSessions(db, guildId, userId = null) {
	const sql = userId
		? `
      SELECT id, guild_id, user_id, channel_id, channel_name, joined_at, join_event_id
      FROM voice_sessions
      WHERE guild_id = ? AND user_id = ? AND left_at IS NULL
      ORDER BY joined_at ASC, id ASC
    `
		: `
      SELECT id, guild_id, user_id, channel_id, channel_name, joined_at, join_event_id
      FROM voice_sessions
      WHERE guild_id = ? AND left_at IS NULL
      ORDER BY user_id ASC, joined_at ASC, id ASC
    `;

	const result = userId
		? await db.prepare(sql).bind(guildId, userId).all()
		: await db.prepare(sql).bind(guildId).all();

	return result.results || [];
}

async function closeVoiceSessions(db, sessions, closedAt, leaveEventId = null) {
	if (!sessions.length) {
		return 0;
	}

	const closedAtSql = toSqlDateTime(closedAt);

	for (const session of sessions) {
		await db
			.prepare(
				`
      UPDATE voice_sessions
      SET
        left_at = MAX(?, joined_at),
        leave_event_id = ?,
        duration_seconds = MAX(CAST((julianday(?) - julianday(joined_at)) * 86400 AS INTEGER), 0)
      WHERE id = ?
    `
			)
			.bind(closedAtSql, leaveEventId, closedAtSql, session.id)
			.run();
	}

	return sessions.length;
}

function buildActiveVoiceStateMap(activeVoiceStates = []) {
	const activeByUser = new Map();

	for (const state of activeVoiceStates) {
		if (!state?.user_id || !state?.channel_id) {
			continue;
		}

		if (!activeByUser.has(state.user_id)) {
			activeByUser.set(state.user_id, {
				user_id: state.user_id,
				channel_id: state.channel_id,
				channel_name: state.channel_name || null,
				is_bot: state.is_bot ? 1 : 0,
			});
		}
	}

	return activeByUser;
}

/**
 * Reconcile open voice sessions against the current live voice state snapshot.
 * This repairs stale open rows after gateway reconnects or missed voice events.
 * @param {D1Database} db
 * @param {string} guildId
 * @param {Array<{user_id: string, channel_id: string, channel_name?: string|null}>} activeVoiceStates
 * @param {string|Date} [observedAt]
 * @returns {Promise<{closedSessions: number, createdSessions: number, duplicateSessionsClosed: number}>}
 */
export async function reconcileVoiceSessions(
	db,
	guildId,
	activeVoiceStates = [],
	observedAt: string | Date = new Date()
) {
	if (!db || !guildId) {
		return { closedSessions: 0, createdSessions: 0, duplicateSessionsClosed: 0 };
	}

	const observedAtSql = toSqlDateTime(observedAt);
	const activeByUser = buildActiveVoiceStateMap(activeVoiceStates);
	const openSessions = await getOpenVoiceSessions(db, guildId);
	const openByUser = new Map();

	for (const session of openSessions) {
		if (!openByUser.has(session.user_id)) {
			openByUser.set(session.user_id, []);
		}
		openByUser.get(session.user_id).push(session);
	}

	let closedSessions = 0;
	let createdSessions = 0;
	let duplicateSessionsClosed = 0;

	for (const [userId, sessions] of openByUser.entries()) {
		const activeState = activeByUser.get(userId);

		if (!activeState) {
			closedSessions += await closeVoiceSessions(db, sessions, observedAtSql);
			continue;
		}

		const matchingSession = sessions.find(
			(session) => session.channel_id === activeState.channel_id
		);
		if (matchingSession) {
			const duplicates = sessions.filter((session) => session.id !== matchingSession.id);
			duplicateSessionsClosed += await closeVoiceSessions(db, duplicates, observedAtSql);
			activeByUser.delete(userId);
			continue;
		}

		closedSessions += await closeVoiceSessions(db, sessions, observedAtSql);

		await db
			.prepare(
				`
INSERT INTO voice_sessions (guild_id, user_id, channel_id, channel_name, joined_at, join_event_id, is_bot)
VALUES (?, ?, ?, ?, ?, NULL, ?)
`
			)
			.bind(
				guildId,
				activeState.user_id,
				activeState.channel_id,
				activeState.channel_name,
				observedAtSql,
				activeState.is_bot
			)
			.run();
		createdSessions++;
		activeByUser.delete(userId);
	}

	for (const activeState of activeByUser.values()) {
		await db
			.prepare(
				`
INSERT INTO voice_sessions (guild_id, user_id, channel_id, channel_name, joined_at, join_event_id, is_bot)
VALUES (?, ?, ?, ?, ?, NULL, ?)
`
			)
			.bind(
				guildId,
				activeState.user_id,
				activeState.channel_id,
				activeState.channel_name,
				observedAtSql,
				activeState.is_bot
			)
			.run();
		createdSessions++;
	}

	return { closedSessions, createdSessions, duplicateSessionsClosed };
}

/** How far apart (in hours) an event and the minute-by-minute check may be and still be one visit. */
const RECONCILE_ADOPT_HOURS = 6;

/**
 * The minute-by-minute check (reconcileVoiceSessions) records a visit it sees before the
 * hourly event replay does. When the replay then reaches the real join, it must take over
 * that row instead of adding a second one, or the visit is counted twice.
 * Returns the row it adopted, or null.
 */
async function adoptReconciledSession(db, guildId, userId, channelId, event) {
	const row = await db
		.prepare(
			`SELECT id, left_at FROM voice_sessions
       WHERE guild_id = ? AND user_id = ? AND channel_id = ?
         AND join_event_id IS NULL
         AND joined_at >= ?
         AND joined_at <= datetime(?, '+${RECONCILE_ADOPT_HOURS} hours')
       ORDER BY joined_at ASC, id ASC LIMIT 1`
		)
		.bind(guildId, userId, channelId, event.created_at, event.created_at)
		.first();
	if (!row) return null;
	await db
		.prepare(
			`UPDATE voice_sessions
SET joined_at = ?, join_event_id = ?, is_bot = COALESCE(is_bot, ?),
duration_seconds = CASE WHEN left_at IS NULL THEN duration_seconds
             ELSE MAX(CAST((julianday(left_at) - julianday(?)) * 86400 AS INTEGER), 0) END
       WHERE id = ?`
		)
		.bind(event.created_at, event.id, event.actor_is_bot ? 1 : 0, event.created_at, row.id)
		.run();
	return row;
}

/**
 * The reverse: the minute-by-minute check closed a visit a little after the user really
 * left. The replayed leave (or move away) carries the true time, so trim that row to it.
 */
async function trimReconciledClose(db, guildId, userId, event) {
	const row = await db
		.prepare(
			`SELECT id FROM voice_sessions
       WHERE guild_id = ? AND user_id = ?
         AND left_at IS NOT NULL AND leave_event_id IS NULL
         AND joined_at <= ? AND left_at > ?
         AND left_at <= datetime(?, '+${RECONCILE_ADOPT_HOURS} hours')
       ORDER BY left_at ASC, id ASC LIMIT 1`
		)
		.bind(guildId, userId, event.created_at, event.created_at, event.created_at)
		.first();
	if (!row) return false;
	await db
		.prepare(
			`UPDATE voice_sessions
       SET left_at = ?, leave_event_id = ?,
           duration_seconds = MAX(CAST((julianday(?) - julianday(joined_at)) * 86400 AS INTEGER), 0)
       WHERE id = ?`
		)
		.bind(event.created_at, event.id, event.created_at, row.id)
		.run();
	return true;
}

/**
 * Process voice sessions from VOICE_JOIN/VOICE_LEAVE events
 * Creates session records for accurate time tracking
 * @param {D1Database} db
 * @param {string} guildId
 * @returns {Promise<{processed: number, sessionsCreated: number, sessionsClosed: number}>}
 */
export async function processVoiceSessions(db, guildId) {
	const checkpoint = await getCheckpoint(db, guildId, 'voice_sessions');

	// Get unprocessed voice events
	const events = await db
		.prepare(
			`
SELECT id, event_type, actor_id, target_id, channel_id, channel_name, created_at, actor_is_bot
FROM event_logs
    WHERE guild_id = ? 
      AND id > ?
      AND event_type IN ('VOICE_JOIN', 'VOICE_LEAVE', 'VOICE_MOVE')
    ORDER BY id ASC
    LIMIT 1000
  `
		)
		.bind(guildId, checkpoint.lastEventId)
		.all();

	if (!events.results?.length) {
		return { processed: 0, sessionsCreated: 0, sessionsClosed: 0 };
	}

	let sessionsCreated = 0;
	let sessionsClosed = 0;
	let lastEventId = checkpoint.lastEventId;

	for (const event of events.results) {
		lastEventId = event.id;
		const voiceUserId = event.actor_id || event.target_id || null;

		if (!voiceUserId) {
			log.warn(
				`[VoiceSessions] Skipping ${event.event_type} ${event.id} in guild ${guildId}: missing actor_id and target_id`
			);
			continue;
		}

		if (event.event_type === 'VOICE_JOIN') {
			const openSessions = await getOpenVoiceSessions(db, guildId, voiceUserId);
			const matchingSession = openSessions.find(
				(session) => session.channel_id === event.channel_id
			);

			if (matchingSession) {
				if (
					matchingSession.join_event_id == null &&
					event.created_at <= matchingSession.joined_at
				) {
					await db
						.prepare(
							'UPDATE voice_sessions SET joined_at = ?, join_event_id = ? WHERE id = ?'
						)
						.bind(event.created_at, event.id, matchingSession.id)
						.run();
				}
				const staleSessions = openSessions.filter(
					(session) => session.id !== matchingSession.id
				);
				if (staleSessions.length > 0) {
					sessionsClosed += await closeVoiceSessions(db, staleSessions, event.created_at);
					log.warn(
						`[VoiceSessions] Closed ${staleSessions.length} stale duplicate session(s) for ${voiceUserId} in guild ${guildId} on duplicate join`
					);
				}

				log.warn(
					`[VoiceSessions] Ignoring duplicate VOICE_JOIN for ${voiceUserId} in guild ${guildId} channel ${event.channel_id}`
				);
				continue;
			}

			if (openSessions.length > 0) {
				sessionsClosed += await closeVoiceSessions(db, openSessions, event.created_at);
				log.warn(
					`[VoiceSessions] Auto-closed ${openSessions.length} stale open session(s) for ${voiceUserId} in guild ${guildId} before new join`
				);
			}

			if (await adoptReconciledSession(db, guildId, voiceUserId, event.channel_id, event)) {
				continue;
			}

			await db
				.prepare(
					`
INSERT INTO voice_sessions (guild_id, user_id, channel_id, channel_name, joined_at, join_event_id, is_bot)
VALUES (?, ?, ?, ?, ?, ?, ?)
`
				)
				.bind(
					guildId,
					voiceUserId,
					event.channel_id,
					event.channel_name,
					event.created_at,
					event.id,
					event.actor_is_bot ? 1 : 0
				)
				.run();
			sessionsCreated++;
		} else if (event.event_type === 'VOICE_LEAVE') {
			const openSessions = await getOpenVoiceSessions(db, guildId, voiceUserId);
			if (!openSessions.length) {
				if (await trimReconciledClose(db, guildId, voiceUserId, event)) continue;
				log.warn(
					`[VoiceSessions] Received VOICE_LEAVE with no open session for ${voiceUserId} in guild ${guildId}`
				);
				continue;
			}

			sessionsClosed += await closeVoiceSessions(
				db,
				openSessions,
				event.created_at,
				event.id
			);
		} else if (event.event_type === 'VOICE_MOVE') {
			const openSessions = await getOpenVoiceSessions(db, guildId, voiceUserId);
			const alreadyThere = openSessions.find(
				(session) => session.channel_id === event.channel_id
			);
			const leaving = openSessions.filter((session) => session !== alreadyThere);
			sessionsClosed += await closeVoiceSessions(db, leaving, event.created_at);
			if (!openSessions.length) {
				// The minute-by-minute check may have closed the old channel a little late.
				await trimReconciledClose(db, guildId, voiceUserId, event);
			}
			if (alreadyThere) {
				if (
					alreadyThere.join_event_id == null &&
					event.created_at <= alreadyThere.joined_at
				) {
					await db
						.prepare(
							'UPDATE voice_sessions SET joined_at = ?, join_event_id = ? WHERE id = ?'
						)
						.bind(event.created_at, event.id, alreadyThere.id)
						.run();
				}
				continue;
			}
			if (await adoptReconciledSession(db, guildId, voiceUserId, event.channel_id, event)) {
				continue;
			}

			// Then create new session in new channel
			await db
				.prepare(
					`
INSERT INTO voice_sessions (guild_id, user_id, channel_id, channel_name, joined_at, join_event_id, is_bot)
VALUES (?, ?, ?, ?, ?, ?, ?)
`
				)
				.bind(
					guildId,
					voiceUserId,
					event.channel_id,
					event.channel_name,
					event.created_at,
					event.id,
					event.actor_is_bot ? 1 : 0
				)
				.run();
			sessionsCreated++;
		}
	}

	// Update checkpoint
	await updateCheckpoint(db, guildId, 'voice_sessions', lastEventId);

	return {
		processed: events.results.length,
		sessionsCreated,
		sessionsClosed,
	};
}

/**
 * Build hourly aggregated statistics for a guild
 * @param {D1Database} db
 * @param {string} guildId
 * @param {{ repair?: boolean }} [options] - repair (default true) re-walks the trailing
 *   HOURLY_REPAIR_DAYS window on every call to catch late-arriving events. That's up to
 *   ~168 hour-buckets x 6 D1 queries each — fine for a background cron run, but far too
 *   slow inline on a page load. Pass repair: false to only process hours newer than the
 *   last checkpoint.
 * @returns {Promise<AggregationResult>}
 */
export async function buildHourlyStats(db, guildId, options: Record<string, any> = {}) {
	const { repair = true } = options;
	if (!db) {
		return {
			success: false,
			periodsProcessed: 0,
			eventsProcessed: 0,
			error: 'Database not available',
		};
	}

	try {
		// Prevent stale open rows from inflating baseline/peak concurrent metrics.
		await closeStaleVoiceSessions(db, guildId);

		// First, process any new voice sessions
		await processVoiceSessions(db, guildId);

		// Get the last fully processed hour
		const lastAggregated = await db
			.prepare(
				`
      SELECT MAX(period_end) as last_period
      FROM aggregated_stats
      WHERE guild_id = ? AND period_type = 'hourly'
    `
			)
			.bind(guildId)
			.first();

		// Determine start time for aggregation
		// If no previous data, start from the earliest available event (up to 90 days back)
		let startTime;
		if (lastAggregated?.last_period) {
			startTime = lastAggregated.last_period;
		} else {
			// Get the earliest event within the retention window
			const earliest = await db
				.prepare(
					`
        SELECT MIN(created_at) as earliest
        FROM event_logs
        WHERE guild_id = ? AND created_at >= datetime('now', '-90 days')
      `
				)
				.bind(guildId)
				.first();

			// First-run / rebuild safety cap: avoid unbounded historical scans in one request.
			const bootstrapStart = new Date(
				Date.now() - HOURLY_BOOTSTRAP_MAX_DAYS * 24 * 60 * 60 * 1000
			)
				.toISOString()
				.slice(0, 19)
				.replace('T', ' ');
			startTime =
				earliest?.earliest && Date.parse(earliest.earliest) > Date.parse(bootstrapStart)
					? earliest.earliest
					: bootstrapStart;
		}

		const repairWindowStart = new Date(Date.now() - HOURLY_REPAIR_DAYS * 24 * 60 * 60 * 1000)
			.toISOString()
			.slice(0, 19)
			.replace('T', ' ');
		const effectiveStart = !repair
			? startTime || repairWindowStart
			: !startTime || Date.parse(startTime) > Date.parse(repairWindowStart)
				? repairWindowStart
				: startTime;

		// Get hours that need processing (completed hours only, not the current hour)
		const hoursToProcess = await db
			.prepare(
				`
      SELECT DISTINCT 
        strftime('%Y-%m-%d %H:00:00', created_at) as period_start,
        strftime('%Y-%m-%d %H:00:00', created_at, '+1 hour') as period_end
      FROM event_logs
      WHERE guild_id = ? 
        AND created_at >= ?
        AND created_at < strftime('%Y-%m-%d %H:00:00', 'now')
      ORDER BY period_start ASC
    `
			)
			.bind(guildId, effectiveStart)
			.all();

		if (!hoursToProcess.results?.length) {
			return { success: true, periodsProcessed: 0, eventsProcessed: 0 };
		}

		let totalEventsProcessed = 0;
		let periodsProcessed = 0;

		for (const period of hoursToProcess.results) {
			// Aggregate member events
			const memberStats = await db
				.prepare(
					`
        SELECT 
SUM(CASE WHEN event_type = 'MEMBER_JOIN' THEN 1 ELSE 0 END) as joins,
SUM(CASE WHEN event_type = 'MEMBER_LEAVE' THEN 1 ELSE 0 END) as leaves,
SUM(CASE WHEN event_type = 'MEMBER_JOIN' AND COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END) as human_joins,
SUM(CASE WHEN event_type = 'MEMBER_LEAVE' AND COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END) as human_leaves
FROM event_logs
        WHERE guild_id = ? 
          AND created_at >= ? 
          AND created_at < ?
          AND event_type IN ('MEMBER_JOIN', 'MEMBER_LEAVE')
      `
				)
				.bind(guildId, period.period_start, period.period_end)
				.first();

			// Aggregate voice activity from sessions
			const voiceStats = await db
				.prepare(
					`
        SELECT 
          COUNT(DISTINCT user_id) as unique_users,
          SUM(
            CASE 
              WHEN left_at IS NULL THEN 
                CAST((julianday(?) - julianday(MAX(joined_at, ?))) * 86400 AS INTEGER)
              WHEN left_at > ? AND joined_at < ? THEN
                CAST((julianday(MIN(left_at, ?)) - julianday(MAX(joined_at, ?))) * 86400 AS INTEGER)
              ELSE 0
            END
          ) as total_seconds
        FROM voice_sessions
        WHERE guild_id = ?
          AND joined_at < ?
          AND (left_at IS NULL OR left_at > ?)
      `
				)
				.bind(
					period.period_end,
					period.period_start,
					period.period_start,
					period.period_end,
					period.period_end,
					period.period_start,
					guildId,
					period.period_end,
					period.period_start
				)
				.first();

			// Calculate peak concurrent voice users
			// First get the baseline: how many users were already in VC at the start of this period
			// Then layer on join/leave deltas within the period to find the true peak
			const baseline = await db
				.prepare(
					`
        SELECT COUNT(*) as count
        FROM voice_sessions
        WHERE guild_id = ?
          AND joined_at < ?
          AND (left_at IS NULL OR left_at >= ?)
      `
				)
				.bind(guildId, period.period_start, period.period_start)
				.first();

			const baselineCount = baseline?.count || 0;

			const peakConcurrent = await db
				.prepare(
					`
        WITH voice_events AS (
          SELECT 
            created_at as event_time,
            CASE 
              WHEN event_type = 'VOICE_JOIN' THEN 1
              WHEN event_type = 'VOICE_LEAVE' THEN -1
              ELSE 0
            END as delta
          FROM event_logs
          WHERE guild_id = ?
            AND created_at >= ?
            AND created_at < ?
            AND event_type IN ('VOICE_JOIN', 'VOICE_LEAVE')
        ),
        running_count AS (
          SELECT 
            event_time,
            ? + SUM(delta) OVER (ORDER BY event_time ROWS UNBOUNDED PRECEDING) as concurrent
          FROM voice_events
        )
        SELECT COALESCE(MAX(concurrent), ?) as peak
        FROM running_count
      `
				)
				.bind(guildId, period.period_start, period.period_end, baselineCount, baselineCount)
				.first();

			// Guardrails: prevent mathematically impossible voice metrics from
			// duplicate/missed gateway events from poisoning historical charts.
			const uniqueUsers = Math.max(voiceStats?.unique_users || 0, 0);
			const rawTotalSeconds = Math.max(voiceStats?.total_seconds || 0, 0);
			const maxPossibleSeconds = uniqueUsers * 3600;
			const safeTotalSeconds = Math.min(rawTotalSeconds, maxPossibleSeconds);
			const rawPeakConcurrent = Math.max(peakConcurrent?.peak || 0, 0);
			const safePeakConcurrent = Math.min(rawPeakConcurrent, uniqueUsers);

			if (rawPeakConcurrent !== safePeakConcurrent || rawTotalSeconds !== safeTotalSeconds) {
				log.warn(
					`[Stats] Clamped impossible voice metrics for ${guildId} ${period.period_start}: ` +
						`rawPeak=${rawPeakConcurrent}, rawSeconds=${rawTotalSeconds}, unique=${uniqueUsers}`
				);
			}

			// Aggregate message activity
			const messageStats = await db
				.prepare(
					`
        SELECT 
COUNT(*) as count,
COUNT(DISTINCT actor_id) as unique_users,
SUM(CASE WHEN COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END) as human_count,
COUNT(DISTINCT CASE WHEN COALESCE(actor_is_bot, 0) = 0 THEN actor_id END) as human_unique_users
FROM event_logs
        WHERE guild_id = ? 
          AND created_at >= ? 
          AND created_at < ?
          AND event_type = 'MESSAGE_CREATE'
      `
				)
				.bind(guildId, period.period_start, period.period_end)
				.first();

			// Total events
			const totalEvents = await db
				.prepare(
					`
        SELECT COUNT(*) as count, MAX(id) as last_id
        FROM event_logs
        WHERE guild_id = ? 
          AND created_at >= ? 
          AND created_at < ?
      `
				)
				.bind(guildId, period.period_start, period.period_end)
				.first();

			// Insert aggregated stats
			await db
				.prepare(
					`
        INSERT INTO aggregated_stats (
          guild_id, period_type, period_start, period_end,
          member_joins, member_leaves, member_net_change,
          voice_total_seconds, voice_unique_users, voice_peak_concurrent,
message_count, message_unique_users,
total_events, last_event_id,
message_human_count, message_human_unique_users, member_human_joins, member_human_leaves
) VALUES (?, 'hourly', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, period_type, period_start)
        DO UPDATE SET
          period_end = excluded.period_end,
          member_joins = excluded.member_joins,
          member_leaves = excluded.member_leaves,
          member_net_change = excluded.member_net_change,
          voice_total_seconds = excluded.voice_total_seconds,
          voice_unique_users = excluded.voice_unique_users,
          voice_peak_concurrent = excluded.voice_peak_concurrent,
          message_count = excluded.message_count,
          message_unique_users = excluded.message_unique_users,
total_events = excluded.total_events,
last_event_id = excluded.last_event_id,
message_human_count = excluded.message_human_count,
message_human_unique_users = excluded.message_human_unique_users,
member_human_joins = excluded.member_human_joins,
member_human_leaves = excluded.member_human_leaves,
processed_at = CURRENT_TIMESTAMP
`
				)
				.bind(
					guildId,
					period.period_start,
					period.period_end,
					memberStats?.joins || 0,
					memberStats?.leaves || 0,
					(memberStats?.joins || 0) - (memberStats?.leaves || 0),
					safeTotalSeconds,
					uniqueUsers,
					safePeakConcurrent,
					messageStats?.count || 0,
					messageStats?.unique_users || 0,
					totalEvents?.count || 0,
					totalEvents?.last_id || null,
					messageStats?.human_count || 0,
					messageStats?.human_unique_users || 0,
					memberStats?.human_joins || 0,
					memberStats?.human_leaves || 0
				)
				.run();

			totalEventsProcessed += totalEvents?.count || 0;
			periodsProcessed++;
		}

		return { success: true, periodsProcessed, eventsProcessed: totalEventsProcessed };
	} catch (error) {
		log.error(`Failed to build hourly stats for ${guildId}:`, error);
		return {
			success: false,
			periodsProcessed: 0,
			eventsProcessed: 0,
			error: error.message || String(error),
		};
	}
}

/**
 * How many different people were in voice, and posted, between two times.
 * Replaces the busiest-hour count the rollups used to store as "unique users".
 * Returns null if the raw rows cannot be read (the caller keeps what it had).
 */
export async function distinctPeopleForDay(db, guildId, from, to) {
	try {
		const voice = await db
			.prepare(
				`SELECT COUNT(DISTINCT user_id) AS n FROM voice_sessions
         WHERE guild_id = ? AND joined_at < ? AND (left_at IS NULL OR left_at > ?)`
			)
			.bind(guildId, to, from)
			.first();
		const messages = await db
			.prepare(
				`SELECT COUNT(DISTINCT actor_id) AS n,
                COUNT(DISTINCT CASE WHEN COALESCE(actor_is_bot, 0) = 0 THEN actor_id END) AS human
         FROM event_logs
         WHERE guild_id = ? AND event_type = 'MESSAGE_CREATE' AND created_at >= ? AND created_at < ?`
			)
			.bind(guildId, from, to)
			.first();
		// Seconds in voice that day, straight from the sessions. Summing the hourly rows misses
		// a visit that runs through an hour with no events (no hourly row is built for it).
		const seconds = await db
			.prepare(
				`SELECT CAST(ROUND(SUM((julianday(MIN(COALESCE(left_at, ?), ?)) - julianday(MAX(joined_at, ?))) * 86400)) AS INTEGER) AS s
FROM voice_sessions
WHERE guild_id = ? AND joined_at < ? AND COALESCE(left_at, ?) > ?`
			)
			.bind(to, to, from, guildId, to, to, from)
			.first();
		return {
			voiceSeconds: Math.max(seconds?.s || 0, 0),
			voice: voice?.n || 0,
			messages: messages?.n || 0,
			humanMessages: messages?.human || 0,
		};
	} catch (error) {
		log.warn(`[Stats] Could not count distinct people for ${guildId} ${from}:`, error);
		return null;
	}
}

/**
 * Build daily aggregated statistics by rolling up hourly data
 * @param {D1Database} db
 * @param {string} guildId
 * @param {{ repair?: boolean }} [options] - see buildHourlyStats; repair: false skips the
 *   forced DAILY_REPAIR_DAYS window and only rolls up days newer than the last checkpoint.
 * @returns {Promise<AggregationResult>}
 */
export async function buildDailyStats(db, guildId, options: Record<string, any> = {}) {
	const { repair = true } = options;
	if (!db) {
		return {
			success: false,
			periodsProcessed: 0,
			eventsProcessed: 0,
			error: 'Database not available',
		};
	}

	try {
		const dailyRepairStart = new Date(Date.now() - DAILY_REPAIR_DAYS * 24 * 60 * 60 * 1000)
			.toISOString()
			.slice(0, 19)
			.replace('T', ' ');

		// Get the last fully processed day
		const lastAggregated = await db
			.prepare(
				`
      SELECT MAX(period_end) as last_period
      FROM aggregated_stats
      WHERE guild_id = ? AND period_type = 'daily'
    `
			)
			.bind(guildId)
			.first();

		const effectiveDailyStart = !repair
			? lastAggregated?.last_period || dailyRepairStart
			: !lastAggregated?.last_period ||
				  Date.parse(lastAggregated.last_period) > Date.parse(dailyRepairStart)
				? dailyRepairStart
				: lastAggregated.last_period;

		// Get days that have hourly data and aren't today
		const daysToProcess = await db
			.prepare(
				`
      SELECT 
        strftime('%Y-%m-%d 00:00:00', period_start) as day_start,
        strftime('%Y-%m-%d 00:00:00', period_start, '+1 day') as day_end,
        COUNT(*) as hour_count
      FROM aggregated_stats
      WHERE guild_id = ? 
        AND period_type = 'hourly'
        AND period_start >= COALESCE(?, datetime('now', '-90 days'))
        AND period_start < strftime('%Y-%m-%d 00:00:00', 'now')
      GROUP BY strftime('%Y-%m-%d', period_start)
      HAVING hour_count >= 1
      ORDER BY day_start ASC
    `
			)
			.bind(guildId, effectiveDailyStart)
			.all();

		if (!daysToProcess.results?.length) {
			return { success: true, periodsProcessed: 0, eventsProcessed: 0 };
		}

		let periodsProcessed = 0;

		for (const day of daysToProcess.results) {
			// Roll up hourly stats into daily
			const dayStats = await db
				.prepare(
					`
        SELECT 
          SUM(member_joins) as member_joins,
          SUM(member_leaves) as member_leaves,
          SUM(voice_total_seconds) as voice_total_seconds,
          MAX(voice_unique_users) as voice_unique_users,
          MAX(voice_peak_concurrent) as voice_peak_concurrent,
          SUM(message_count) as message_count,
          MAX(message_unique_users) as message_unique_users,
          SUM(total_events) as total_events,
MAX(last_event_id) as last_event_id,
SUM(message_human_count) as message_human_count,
SUM(member_human_joins) as member_human_joins,
SUM(member_human_leaves) as member_human_leaves,
COUNT(message_human_count) as human_hours
FROM aggregated_stats
WHERE guild_id = ?
AND period_type = 'hourly'
AND period_start >= ?
AND period_start < ?
      `
				)
				.bind(guildId, day.day_start, day.day_end)
				.first();

			// "Unique users" for a day is the number of different people, not the busiest hour's
			// count. Count them from the raw rows (sessions and events are kept 90 days).
			const distinct = await distinctPeopleForDay(db, guildId, day.day_start, day.day_end);
			if (distinct) {
				dayStats.voice_unique_users = distinct.voice;
				dayStats.voice_total_seconds = distinct.voiceSeconds;
				dayStats.message_unique_users = distinct.messages;
			}

			// Insert daily aggregation
			await db
				.prepare(
					`
        INSERT INTO aggregated_stats (
          guild_id, period_type, period_start, period_end,
          member_joins, member_leaves, member_net_change,
          voice_total_seconds, voice_unique_users, voice_peak_concurrent,
message_count, message_unique_users,
total_events, last_event_id,
message_human_count, message_human_unique_users, member_human_joins, member_human_leaves
) VALUES (?, 'daily', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, period_type, period_start)
        DO UPDATE SET
          period_end = excluded.period_end,
          member_joins = excluded.member_joins,
          member_leaves = excluded.member_leaves,
          member_net_change = excluded.member_net_change,
          voice_total_seconds = excluded.voice_total_seconds,
          voice_unique_users = excluded.voice_unique_users,
          voice_peak_concurrent = excluded.voice_peak_concurrent,
          message_count = excluded.message_count,
          message_unique_users = excluded.message_unique_users,
total_events = excluded.total_events,
last_event_id = excluded.last_event_id,
message_human_count = excluded.message_human_count,
message_human_unique_users = excluded.message_human_unique_users,
member_human_joins = excluded.member_human_joins,
member_human_leaves = excluded.member_human_leaves,
processed_at = CURRENT_TIMESTAMP
`
				)
				.bind(
					guildId,
					day.day_start,
					day.day_end,
					dayStats?.member_joins || 0,
					dayStats?.member_leaves || 0,
					(dayStats?.member_joins || 0) - (dayStats?.member_leaves || 0),
					dayStats?.voice_total_seconds || 0,
					dayStats?.voice_unique_users || 0,
					dayStats?.voice_peak_concurrent || 0,
					dayStats?.message_count || 0,
					dayStats?.message_unique_users || 0,
					dayStats?.total_events || 0,
					dayStats?.last_event_id || null,
					dayStats?.human_hours ? dayStats.message_human_count || 0 : null,
					distinct ? distinct.humanMessages : null,
					dayStats?.human_hours ? dayStats.member_human_joins || 0 : null,
					dayStats?.human_hours ? dayStats.member_human_leaves || 0 : null
				)
				.run();

			periodsProcessed++;
		}

		return { success: true, periodsProcessed, eventsProcessed: 0 };
	} catch (error) {
		log.error(`Failed to build daily stats for ${guildId}:`, error);
		return {
			success: false,
			periodsProcessed: 0,
			eventsProcessed: 0,
			error: error.message || String(error),
		};
	}
}

/**
 * Run full stats aggregation for a guild
 * @param {D1Database} db
 * @param {string} guildId
 * @param {{ repair?: boolean }} [options] - see buildHourlyStats/buildDailyStats
 * @returns {Promise<{hourly: AggregationResult, daily: AggregationResult}>}
 */
export async function runStatsAggregation(db, guildId, options: Record<string, any> = {}) {
	const hourly = await buildHourlyStats(db, guildId, options);
	const daily = await buildDailyStats(db, guildId, options);

	return { hourly, daily };
}

/**
 * Get aggregated stats for display
 * @param {D1Database} db
 * @param {string} guildId
 * @param {Object} options
 * @param {'hourly'|'daily'} options.periodType
 * @param {string} options.startDate - ISO date string
 * @param {string} options.endDate - ISO date string
 * @returns {Promise<Array>}
 */
export async function getAggregatedStats(db, guildId, options: Record<string, any> = {}) {
	if (!db) return [];

	const { periodType = 'daily', startDate, endDate } = options;

	let query = `
    SELECT * FROM aggregated_stats
    WHERE guild_id = ? AND period_type = ?
  `;
	const params = [guildId, periodType];

	if (startDate) {
		query += ' AND period_start >= ?';
		params.push(startDate);
	}

	if (endDate) {
		query += ' AND period_end <= ?';
		params.push(endDate);
	}

	query += ' ORDER BY period_start ASC';

	try {
		const result = await db
			.prepare(query)
			.bind(...params)
			.all();
		return result.results || [];
	} catch (error) {
		log.error('Failed to get aggregated stats:', error);
		return [];
	}
}

/**
 * Get voice activity summary
 * @param {D1Database} db
 * @param {string} guildId
 * @param {'24h'|'7d'|'30d'} period
 * @returns {Promise<Object>}
 */
export async function getVoiceActivitySummary(db, guildId, period = '7d') {
	if (!db) {
		return {
			totalSeconds: 0,
			totalMinutes: 0,
			totalHours: 0,
			uniqueUsers: 0,
			avgSessionMinutes: 0,
		};
	}

	const { timeRange } = getPeriodRange(period, 7);

	try {
		// Get from aggregated stats if available
		const aggregated = await db
			.prepare(
				`
      SELECT 
        SUM(voice_total_seconds) as total_seconds,
        MAX(voice_unique_users) as unique_users
      FROM ${rollupRows('voice_total_seconds, voice_unique_users')}
    `
			)
			.bind(guildId, timeRange, guildId, timeRange)
			.first();

		// Add the current in-progress hour so summaries stay aligned with live activity.
		const partial = await getCurrentHourPartialStats(db, guildId);

		// Get session stats for more detail
		const sessions = await db
			.prepare(
				`
      SELECT 
        COUNT(*) as session_count,
        COUNT(DISTINCT user_id) as unique_users,
        AVG(duration_seconds) as avg_duration
      FROM voice_sessions
      WHERE guild_id = ? 
        AND joined_at < datetime('now')
        AND COALESCE(left_at, datetime('now')) > datetime('now', ?)
    `
			)
			.bind(guildId, timeRange)
			.first();

		const totalSeconds = (aggregated?.total_seconds || 0) + (partial?.voice_total_seconds || 0);

		return {
			totalSeconds,
			totalMinutes: Math.round(totalSeconds / 60),
			totalHours: Math.round((totalSeconds / 3600) * 10) / 10,
			uniqueUsers:
				sessions?.unique_users ||
				aggregated?.unique_users ||
				partial?.voice_unique_users ||
				0,
			sessionCount: sessions?.session_count || 0,
			avgSessionMinutes: Math.round((sessions?.avg_duration || 0) / 60),
		};
	} catch (error) {
		log.error('Failed to get voice activity summary:', error);
		return failed({
			totalSeconds: 0,
			totalMinutes: 0,
			totalHours: 0,
			uniqueUsers: 0,
			avgSessionMinutes: 0,
		});
	}
}

/**
 * Get member growth summary
 * @param {D1Database} db
 * @param {string} guildId
 * @param {'24h'|'7d'|'30d'} period
 * @returns {Promise<Object>}
 */
export async function getMemberGrowthSummary(db, guildId, period = '7d') {
	if (!db) {
		return { joins: 0, leaves: 0, netChange: 0, dailyAverage: 0 };
	}

	const { timeRange, days } = getPeriodRange(period, 7);

	try {
		const stats = await db
			.prepare(
				`
      SELECT 
SUM(member_joins) as joins,
SUM(member_leaves) as leaves,
SUM(member_net_change) as net_change,
SUM(COALESCE(member_human_joins, member_joins)) as joins_human,
SUM(COALESCE(member_human_leaves, member_leaves)) as leaves_human
FROM ${rollupRows('member_joins, member_leaves, member_net_change, member_human_joins, member_human_leaves')}
    `
			)
			.bind(guildId, timeRange, guildId, timeRange)
			.first();

		const joins = stats?.joins || 0;
		const leaves = stats?.leaves || 0;
		const netChange = stats?.net_change || joins - leaves;

		const joinsHuman = stats?.joins_human || 0;
		const leavesHuman = stats?.leaves_human || 0;

		return {
			joins,
			leaves,
			netChange,
			joinsHuman,
			leavesHuman,
			netChangeHuman: joinsHuman - leavesHuman,
			dailyAverage: Math.round((netChange / days) * 10) / 10,
		};
	} catch (error) {
		log.error('Failed to get member growth summary:', error);
		return failed({ joins: 0, leaves: 0, netChange: 0, dailyAverage: 0 });
	}
}

/**
 * Clean up old voice sessions and aggregated data
 * @param {D1Database} db
 * @param {string} [guildId] - Optional guild ID, cleans all if not provided
 * @returns {Promise<{sessionsDeleted: number, aggregatesDeleted: number}>}
 */
export async function cleanupOldData(db, guildId = null) {
	if (!db) return { sessionsDeleted: 0, aggregatesDeleted: 0 };

	// Batched and budgeted: these tables had never been pruned, so the first run
	// after scheduling faces months of backlog. A single unbounded DELETE there
	// can spend the whole daily D1 write allowance (one row-write per row plus
	// one per index — 5 and 5 respectively here) and take live logging with it.
	// The backlog drains over successive nights instead.
	const sessions = await deleteInBatches(db, {
		table: 'voice_sessions',
		where: guildId
			? `guild_id = ? AND left_at IS NOT NULL AND left_at < datetime('now', '-90 days')`
			: `left_at IS NOT NULL AND left_at < datetime('now', '-90 days')`,
		binds: guildId ? [guildId] : [],
		budget: VOICE_SESSION_DELETE_BUDGET,
		label: 'voice_sessions (>90d)',
	});

	// Hourly aggregates older than 30 days; the daily rollups they fed are kept
	// forever and are what the charts actually read.
	const hourly = await deleteInBatches(db, {
		table: 'aggregated_stats',
		where: guildId
			? `guild_id = ? AND period_type = 'hourly' AND period_start < datetime('now', '-30 days')`
			: `period_type = 'hourly' AND period_start < datetime('now', '-30 days')`,
		binds: guildId ? [guildId] : [],
		budget: HOURLY_AGGREGATE_DELETE_BUDGET,
		label: 'aggregated_stats hourly (>30d)',
	});

	return {
		sessionsDeleted: sessions.deleted,
		aggregatesDeleted: hourly.deleted,
		budgetExhausted: sessions.budgetExhausted || hourly.budgetExhausted,
	};
}

/**
 * Get global member growth data across all guilds (for superadmin)
 * @param {D1Database} db
 * @param {'7d'|'30d'} period
 * @returns {Promise<Array<{date: string, joins: number, leaves: number, netChange: number}>>}
 */
export async function getGlobalMemberGrowthChart(db, period = '30d') {
	if (!db) return [];

	const days = period === '7d' ? 7 : 30;
	const timeRange = period === '7d' ? '-7 days' : '-30 days';

	try {
		const result = await db
			.prepare(
				`
      SELECT 
        date(period_start) as date,
        SUM(member_joins) as joins,
        SUM(member_leaves) as leaves,
        SUM(member_net_change) as net_change
      FROM aggregated_stats
      WHERE period_type = 'daily'
        AND period_start >= datetime('now', ?)
      GROUP BY date(period_start)
      ORDER BY date ASC
    `
			)
			.bind(timeRange)
			.all();

		const rawData = (result.results || []).map((row) => ({
			date: row.date,
			joins: row.joins || 0,
			leaves: row.leaves || 0,
			netChange: row.net_change || 0,
		}));

		// Add today's partial data from hourly aggregations
		const today = getTodayDateString();
		const todayStats = await getTodayPartialStats(db, null);
		rawData.push({
			date: today,
			joins: todayStats.member_joins,
			leaves: todayStats.member_leaves,
			netChange: todayStats.member_net_change,
		});

		return fillDateGaps(rawData, days, { joins: 0, leaves: 0, netChange: 0 });
	} catch (error) {
		log.error('Failed to get global member growth chart:', error);
		return [];
	}
}

/**
 * Get global voice activity data across all guilds (for superadmin)
 * @param {D1Database} db
 * @param {'7d'|'30d'} period
 * @returns {Promise<Array<{date: string, totalMinutes: number, uniqueUsers: number}>>}
 */
export async function getGlobalVoiceActivityChart(db, period = '30d') {
	if (!db) return [];

	const days = period === '7d' ? 7 : 30;
	const timeRange = period === '7d' ? '-7 days' : '-30 days';

	try {
		const result = await db
			.prepare(
				`
      SELECT 
        date(period_start) as date,
        SUM(voice_total_seconds) as total_seconds,
        SUM(voice_unique_users) as unique_users
      FROM aggregated_stats
      WHERE period_type = 'daily'
        AND period_start >= datetime('now', ?)
      GROUP BY date(period_start)
      ORDER BY date ASC
    `
			)
			.bind(timeRange)
			.all();

		const rawData = (result.results || []).map((row) => ({
			date: row.date,
			totalMinutes: Math.round((row.total_seconds || 0) / 60),
			totalHours: Math.round(((row.total_seconds || 0) / 3600) * 10) / 10,
			uniqueUsers: row.unique_users || 0,
		}));

		// Add today's partial data from hourly aggregations
		const today = getTodayDateString();
		const todayStats = await getTodayPartialStats(db, null);
		const todaySeconds = todayStats.voice_total_seconds;
		rawData.push({
			date: today,
			totalMinutes: Math.round(todaySeconds / 60),
			totalHours: Math.round((todaySeconds / 3600) * 10) / 10,
			uniqueUsers: todayStats.voice_unique_users,
		});

		return fillDateGaps(rawData, days, { totalMinutes: 0, totalHours: 0, uniqueUsers: 0 });
	} catch (error) {
		log.error('Failed to get global voice activity chart:', error);
		return [];
	}
}

/**
 * Get global totals across all guilds (for superadmin)
 * @param {D1Database} db
 * @param {'7d'|'30d'} period
 * @returns {Promise<Object>}
 */
export async function getGlobalStatsSummary(db, period = '30d') {
	if (!db)
		return {
			memberJoins: 0,
			memberLeaves: 0,
			memberNetChange: 0,
			voiceTotalHours: 0,
			voiceUniqueUsers: 0,
			totalMessages: 0,
			totalEvents: 0,
		};

	const timeRange = period === '30d' ? '-30 days' : '-7 days';

	try {
		const result = await db
			.prepare(
				`
      SELECT 
        SUM(member_joins) as member_joins,
        SUM(member_leaves) as member_leaves,
        SUM(member_net_change) as member_net_change,
        SUM(voice_total_seconds) as voice_total_seconds,
        SUM(voice_unique_users) as voice_unique_users,
        SUM(message_count) as message_count,
        SUM(total_events) as total_events
      FROM aggregated_stats
      WHERE period_type = 'daily'
        AND period_start >= datetime('now', ?)
    `
			)
			.bind(timeRange)
			.first();

		return {
			memberJoins: result?.member_joins || 0,
			memberLeaves: result?.member_leaves || 0,
			memberNetChange: result?.member_net_change || 0,
			voiceTotalHours: Math.round(((result?.voice_total_seconds || 0) / 3600) * 10) / 10,
			voiceUniqueUsers: result?.voice_unique_users || 0,
			totalMessages: result?.message_count || 0,
			totalEvents: result?.total_events || 0,
		};
	} catch (error) {
		log.error('Failed to get global stats summary:', error);
		return {
			memberJoins: 0,
			memberLeaves: 0,
			memberNetChange: 0,
			voiceTotalHours: 0,
			voiceUniqueUsers: 0,
			totalMessages: 0,
			totalEvents: 0,
		};
	}
}

/**
 * Get today's date as YYYY-MM-DD string, adjusted for timezone
 * @param {string|null} timezone - IANA timezone name
 * @returns {string}
 */
function getTodayDateString(timezone = null) {
	if (!timezone) return new Date().toISOString().split('T')[0];
	try {
		const parts = new Intl.DateTimeFormat('en-CA', {
			timeZone: timezone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
		}).format(new Date());
		return parts; // en-CA gives YYYY-MM-DD format
	} catch {
		return new Date().toISOString().split('T')[0];
	}
}

/**
 * Get today's partial stats from hourly aggregations for a specific guild
 * @param {D1Database} db
 * @param {string|null} guildId - Guild ID, or null for global stats
 * @returns {Promise<{voice_total_seconds: number, voice_unique_users: number, voice_peak_concurrent: number, member_joins: number, member_leaves: number, member_net_change: number, message_count: number, message_unique_users: number, total_events: number}>}
 */
async function getTodayPartialStats(db, guildId = null) {
	const empty = {
		voice_total_seconds: 0,
		voice_unique_users: 0,
		voice_peak_concurrent: 0,
		member_joins: 0,
		member_leaves: 0,
		member_net_change: 0,
		message_count: 0,
		message_unique_users: 0,
		total_events: 0,
	};

	try {
		const guildFilter = guildId ? 'AND guild_id = ?' : '';
		const params = guildId ? [guildId] : [];

		// Get stats from completed hourly aggregations for today
		const aggregated = await db
			.prepare(
				`
      SELECT 
        COALESCE(SUM(voice_total_seconds), 0) as voice_total_seconds,
        COALESCE(MAX(voice_unique_users), 0) as voice_unique_users,
        COALESCE(MAX(voice_peak_concurrent), 0) as voice_peak_concurrent,
        COALESCE(SUM(member_joins), 0) as member_joins,
        COALESCE(SUM(member_leaves), 0) as member_leaves,
        COALESCE(SUM(member_net_change), 0) as member_net_change,
        COALESCE(SUM(message_count), 0) as message_count,
        COALESCE(MAX(message_unique_users), 0) as message_unique_users,
        COALESCE(SUM(total_events), 0) as total_events
      FROM aggregated_stats
      WHERE period_type = 'hourly'
        AND period_start >= strftime('%Y-%m-%d 00:00:00', 'now')
        AND period_start < strftime('%Y-%m-%d 00:00:00', 'now', '+1 day')
        ${guildFilter}
    `
			)
			.bind(...params)
			.first();

		// Also count raw events from the current (incomplete) hour that haven't
		// been aggregated yet, so the chart stays in sync with the overview card.
		const currentHour = await db
			.prepare(
				`
      SELECT 
        COALESCE(SUM(CASE WHEN event_type = 'MEMBER_JOIN' THEN 1 ELSE 0 END), 0) as member_joins,
        COALESCE(SUM(CASE WHEN event_type = 'MEMBER_LEAVE' THEN 1 ELSE 0 END), 0) as member_leaves,
        COALESCE(SUM(CASE WHEN event_type = 'MESSAGE_CREATE' THEN 1 ELSE 0 END), 0) as message_count,
        COALESCE(COUNT(DISTINCT CASE WHEN event_type = 'MESSAGE_CREATE' THEN actor_id END), 0) as message_unique_users,
        COUNT(*) as total_events
      FROM event_logs
      WHERE created_at >= strftime('%Y-%m-%d %H:00:00', 'now')
        ${guildFilter}
    `
			)
			.bind(...params)
			.first();

		const result = aggregated || empty;
		if (currentHour) {
			result.member_joins += currentHour.member_joins || 0;
			result.member_leaves += currentHour.member_leaves || 0;
			result.member_net_change = result.member_joins - result.member_leaves;
			result.message_count += currentHour.message_count || 0;
			result.message_unique_users = Math.max(
				result.message_unique_users || 0,
				currentHour.message_unique_users || 0
			);
			result.total_events += currentHour.total_events || 0;
		}

		return result;
	} catch (error) {
		log.error("Failed to get today's partial stats:", error);
		return empty;
	}
}

/**
 * Get partial stats for the current (incomplete) UTC hour.
 * Captures raw events and active voice sessions not yet in hourly aggregations.
 * @param {D1Database} db
 * @param {string|null} guildId - Guild ID, or null for global stats
 * @returns {Promise<Object>}
 */
async function getCurrentHourPartialStats(db, guildId = null) {
	const empty = {
		voice_total_seconds: 0,
		voice_unique_users: 0,
		voice_peak_concurrent: 0,
		member_joins: 0,
		member_leaves: 0,
		member_net_change: 0,
		message_count: 0,
		message_human_count: 0,
		message_unique_users: 0,
		total_events: 0,
	};

	try {
		const guildFilter = guildId ? 'AND guild_id = ?' : '';
		const params = guildId ? [guildId] : [];

		// Count raw events from the current (incomplete) hour
		const currentHour = await db
			.prepare(
				`
      SELECT 
        COALESCE(SUM(CASE WHEN event_type = 'MEMBER_JOIN' THEN 1 ELSE 0 END), 0) as member_joins,
        COALESCE(SUM(CASE WHEN event_type = 'MEMBER_LEAVE' THEN 1 ELSE 0 END), 0) as member_leaves,
COALESCE(SUM(CASE WHEN event_type = 'MESSAGE_CREATE' THEN 1 ELSE 0 END), 0) as message_count,
COALESCE(SUM(CASE WHEN event_type = 'MESSAGE_CREATE' AND COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END), 0) as message_human_count,
COALESCE(COUNT(DISTINCT CASE WHEN event_type = 'MESSAGE_CREATE' THEN actor_id END), 0) as message_unique_users,
COUNT(*) as total_events
FROM event_logs
WHERE created_at >= strftime('%Y-%m-%d %H:00:00', 'now')
${guildFilter}
`
			)
			.bind(...params)
			.first();

		// Voice time from sessionsoverlapping the current hour.
		// Include sessions that started in previous hours and continued into this one,
		// while still capping to a 24h lookback to avoid stale orphaned sessions.
		// An open session always counts: at exactly HH:00:00 "now" is not after the hour start.
		const voiceStats = await db
			.prepare(
				`
      SELECT
        COUNT(DISTINCT user_id) as unique_users,
        COALESCE(SUM(
          CAST(
            (julianday(MIN(COALESCE(left_at, datetime('now')), datetime('now'))) -
             julianday(MAX(joined_at, strftime('%Y-%m-%d %H:00:00', 'now'))))
            * 86400
          AS INTEGER)
        ), 0) as total_seconds
      FROM voice_sessions
      WHERE joined_at < datetime('now')
        AND joined_at >= datetime('now', '-24 hours')
        AND (left_at IS NULL OR left_at > strftime('%Y-%m-%d %H:00:00', 'now'))
        AND joined_at < datetime('now')
        ${guildFilter}
    `
			)
			.bind(...params)
			.first();

		// Compute a partial peak concurrent value for the in-progress hour using
		// baseline-at-hour-start + join/leave deltas within this hour.
		const peakConcurrent = await db
			.prepare(
				`
      WITH baseline AS (
        SELECT COUNT(*) as base_count
        FROM voice_sessions
        WHERE joined_at < strftime('%Y-%m-%d %H:00:00', 'now')
          AND joined_at >= datetime('now', '-24 hours')
          AND (left_at IS NULL OR left_at >= strftime('%Y-%m-%d %H:00:00', 'now'))
          ${guildFilter}
      ),
      voice_events AS (
        SELECT
          created_at as event_time,
          id,
          CASE
            WHEN event_type = 'VOICE_JOIN' THEN 1
            WHEN event_type = 'VOICE_LEAVE' THEN -1
            ELSE 0
          END as delta
        FROM event_logs
        WHERE created_at >= strftime('%Y-%m-%d %H:00:00', 'now')
          AND created_at < datetime('now')
          AND event_type IN ('VOICE_JOIN', 'VOICE_LEAVE')
          ${guildFilter}
      ),
      running_count AS (
        SELECT
          event_time,
          (SELECT base_count FROM baseline) + SUM(delta) OVER (
            ORDER BY event_time ASC, id ASC ROWS UNBOUNDED PRECEDING
          ) as concurrent
        FROM voice_events
      )
SELECT COALESCE(MAX(concurrent), (SELECT base_count FROM baseline), 0) as peak
FROM running_count
`
			)
			// The guild filter appears twice (baseline and events), so it is bound twice.
			.bind(...params, ...params)
			.first();

		const partialUniqueUsers = Math.max(voiceStats?.unique_users || 0, 0);
		const partialRawSeconds = Math.max(voiceStats?.total_seconds || 0, 0);
		const partialMaxSeconds = partialUniqueUsers * 3600;
		const partialSafeSeconds = Math.min(partialRawSeconds, partialMaxSeconds);
		const partialRawPeak = Math.max(peakConcurrent?.peak || 0, 0);
		const partialSafePeak = Math.min(partialRawPeak, partialUniqueUsers);

		return {
			voice_total_seconds: partialSafeSeconds,
			voice_unique_users: partialUniqueUsers,
			voice_peak_concurrent: partialSafePeak,
			member_joins: currentHour?.member_joins || 0,
			member_leaves: currentHour?.member_leaves || 0,
			member_net_change: (currentHour?.member_joins || 0) - (currentHour?.member_leaves || 0),
			message_count: currentHour?.message_count || 0,
			message_human_count: currentHour?.message_human_count || 0,
			message_unique_users: currentHour?.message_unique_users || 0,
			total_events: currentHour?.total_events || 0,
		};
	} catch (error) {
		log.error('Failed to get current hour partial stats:', error);
		return failed({ ...empty });
	}
}

/**
 * Fill date gaps in chart data, ensuring every day in the range has an entry
 * @param {Array<Object>} data - Array of objects with a 'date' property (YYYY-MM-DD)
 * @param {number} days - Number of days to cover
 * @param {Object} defaults - Default values for missing days
 * @param {string|null} timezone - IANA timezone name for "today" calculation
 * @returns {Array<Object>} - Data with gaps filled
 */
function fillDateGaps(data, days, defaults = {}, timezone = null) {
	const todayStr = getTodayDateString(timezone);
	const today = new Date(todayStr + 'T00:00:00Z');
	const dateMap = new Map();

	// Index existing data by date
	for (const row of data) {
		dateMap.set(row.date, { ...row, hasData: row.hasData !== false });
	}

	const filled = [];
	for (let i = days - 1; i >= 0; i--) {
		const d = new Date(today);
		d.setUTCDate(d.getUTCDate() - i);
		const dateStr = d.toISOString().split('T')[0];

		if (dateMap.has(dateStr)) {
			filled.push(dateMap.get(dateStr));
		} else {
			filled.push({ date: dateStr, ...defaults, hasData: false });
		}
	}

	return filled;
}

/**
 * Close stale orphaned voice sessions that haven't been properly closed.
 * Sessions older than 24 hours without a leave event are marked as closed.
 * @param {D1Database} db
 * @param {string|null} guildId - Optional guild ID, closes all if not provided
 * @returns {Promise<{closed: number, error?: string}>}
 */
export async function closeStaleVoiceSessions(db, guildId = null) {
	if (!db) {
		return { closed: 0, error: 'No database connection' };
	}

	try {
		const guildFilter = guildId ? 'AND guild_id = ?' : '';
		const params = guildId ? [guildId] : [];

		// Close sessions that joined more than 24 hours ago and have no leave_at. They are
		// closed at 24 hours, not now: a missed leave three days ago is not 72 hours of voice.
		const result = await db
			.prepare(
				`
      UPDATE voice_sessions
      SET left_at = datetime(joined_at, '+24 hours'), duration_seconds = 86400
      WHERE left_at IS NULL
        AND joined_at < datetime('now', '-24 hours')
        ${guildFilter}
    `
			)
			.bind(...params)
			.run();

		const closed = result.meta?.changes || 0;
		if (closed > 0) {
			log.warn(
				`[Stats] Closed ${closed} stale orphaned voice sessions${guildId ? ` for ${guildId}` : ' globally'}`
			);
		}

		return { closed };
	} catch (error) {
		log.error('Failed to close stale voice sessions:', error);
		return { closed: 0, error: error.message };
	}
}

/**
 * Get member growth chart data for a specific server
 * @param {D1Database} db
 * @param {string} guildId
 * @param {'7d'|'30d'} period
 * @returns {Promise<Array<{date: string, joins: number, leaves: number, netChange: number, joinsHuman: number, leavesHuman: number, netChangeHuman: number}>>}
 */
export async function getMemberGrowthChart(db, guildId, period = '30d', timezone = null) {
	if (!db || !guildId) return [];

	const { days, timeRange } = getPeriodRange(period, 30);
	const tzOffset = getTimezoneOffsetSQL(timezone);

	try {
		// Source growth directly from raw member events so charts remain accurate
		// even if aggregation jobs are delayed.
		const result = await db
			.prepare(
				`
      SELECT 
        date(datetime(created_at, '${tzOffset}')) as date,
        SUM(CASE WHEN event_type = 'MEMBER_JOIN' THEN 1 ELSE 0 END) as joins,
        SUM(CASE WHEN event_type = 'MEMBER_LEAVE' THEN 1 ELSE 0 END) as leaves,
        SUM(CASE WHEN event_type = 'MEMBER_JOIN' AND COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END) as joins_human,
        SUM(CASE WHEN event_type = 'MEMBER_LEAVE' AND COALESCE(actor_is_bot, 0) = 0 THEN 1 ELSE 0 END) as leaves_human
      FROM event_logs
      WHERE guild_id = ?
        AND created_at >= datetime('now', ?)
        AND event_type IN ('MEMBER_JOIN', 'MEMBER_LEAVE')
      GROUP BY date
      ORDER BY date ASC
    `
			)
			.bind(guildId, timeRange)
			.all();

		const rawData = (result.results || []).map((row) => ({
			date: row.date,
			joins: row.joins || 0,
			leaves: row.leaves || 0,
			netChange: (row.joins || 0) - (row.leaves || 0),
			joinsHuman: row.joins_human || 0,
			leavesHuman: row.leaves_human || 0,
			netChangeHuman: (row.joins_human || 0) - (row.leaves_human || 0),
			hasData: true,
		}));

		const rawByDate = new Map<any, any>(rawData.map((row) => [row.date, row]));

		// No current-hour top-up here: the query above reads raw events, which already
		// include the hour in progress. Adding it again would double count "today".

		// Fill in missing dates with zero values so the chart is continuous
		return fillDateGaps(
			Array.from(rawByDate.values()),
			days,
			{ joins: 0, leaves: 0, netChange: 0, joinsHuman: 0, leavesHuman: 0, netChangeHuman: 0 },
			timezone
		);
	} catch (error) {
		log.error(`Failed to get member growth chart for guild ${guildId}:`, error);
		return failed([]);
	}
}

/**
 * Different people per local day, from the raw rows, for the days the hourly rollups
 * cover. A rollup can only give the busiest hour's count, which is not the same thing.
 * Returns an empty map if the raw rows cannot be read; the chart then keeps the rollup value.
 */
async function distinctPeopleByLocalDate(db, guildId, days, tzOffset) {
	const out = new Map<string, { voice: number; messages: number; humanMessages: number }>();
	const span = Math.max(1, Math.min(Math.floor(days) || 1, HOURLY_FULL_DAYS));
	try {
		const voice = await db
			.prepare(
				`SELECT d, COUNT(DISTINCT user_id) AS n FROM (
           SELECT date(datetime(joined_at, '${tzOffset}')) AS d, user_id FROM voice_sessions
           WHERE guild_id = ? AND joined_at >= datetime('now', '-${span + 1} days')
           UNION ALL
           SELECT date(datetime(COALESCE(left_at, datetime('now')), '${tzOffset}')) AS d, user_id
           FROM voice_sessions
           WHERE guild_id = ? AND joined_at >= datetime('now', '-${span + 1} days')
         ) GROUP BY d`
			)
			.bind(guildId, guildId)
			.all();
		for (const row of voice.results || []) {
			out.set(row.d, { voice: row.n || 0, messages: 0, humanMessages: 0 });
		}
		const messages = await db
			.prepare(
				`SELECT date(datetime(created_at, '${tzOffset}')) AS d,
                COUNT(DISTINCT actor_id) AS n,
                COUNT(DISTINCT CASE WHEN COALESCE(actor_is_bot, 0) = 0 THEN actor_id END) AS human
         FROM event_logs
         WHERE guild_id = ? AND event_type = 'MESSAGE_CREATE'
           AND created_at >= datetime('now', '-${span + 1} days')
         GROUP BY d`
			)
			.bind(guildId)
			.all();
		for (const row of messages.results || []) {
			const cur = out.get(row.d) || { voice: 0, messages: 0, humanMessages: 0 };
			cur.messages = row.n || 0;
			cur.humanMessages = row.human || 0;
			out.set(row.d, cur);
		}
	} catch (error) {
		log.warn(`[Stats] Could not count distinct people per day for ${guildId}:`, error);
		out.clear();
	}
	return out;
}

/**
 * Get voice activity chart data for a specific server
 * @param {D1Database} db
 * @param {string} guildId
 * @param {'7d'|'30d'} period
 * @returns {Promise<Array<{date: string, totalMinutes: number, totalHours: number, uniqueUsers: number}>>}
 */
export async function getVoiceActivityChart(db, guildId, period = '30d', timezone = null) {
	if (!db || !guildId) return [];

	const { days, timeRange } = getPeriodRange(period, 30);
	const tzOffset = getTimezoneOffsetSQL(timezone);

	try {
		// Use hourly records grouped by local date for proper timezone alignment.
		// Daily records cover UTC days so shifting their labels doesn't realign
		// the underlying data to local calendar days.
		const result = await db
			.prepare(
				`
      SELECT 
        date,
        SUM(voice_total_seconds) as total_seconds,
        MAX(voice_unique_users) as unique_users,
        MAX(voice_peak_concurrent) as peak_concurrent
      FROM ${rollupRows('voice_total_seconds, voice_unique_users, voice_peak_concurrent', tzOffset)}
      GROUP BY date
      ORDER BY date ASC
    `
			)
			.bind(guildId, timeRange, guildId, timeRange)
			.all();

		const rawData = (result.results || []).map((row) => ({
			date: row.date,
			totalMinutes: Math.round((row.total_seconds || 0) / 60),
			totalHours: Math.round(((row.total_seconds || 0) / 3600) * 10) / 10,
			uniqueUsers: row.unique_users || 0,
			peakConcurrent: row.peak_concurrent || 0,
			hasData: true,
		}));

		// Add the current (incomplete) hour's data to today's local date
		const today = getTodayDateString(timezone);
		const partial = await getCurrentHourPartialStats(db, guildId);
		const existingToday = rawData.find((r) => r.date === today);
		if (existingToday) {
			const totalSeconds = existingToday.totalMinutes * 60 + partial.voice_total_seconds;
			existingToday.totalMinutes = Math.round(totalSeconds / 60);
			existingToday.totalHours = Math.round((totalSeconds / 3600) * 10) / 10;
			existingToday.uniqueUsers = Math.max(
				existingToday.uniqueUsers,
				partial.voice_unique_users
			);
			existingToday.peakConcurrent = Math.max(
				existingToday.peakConcurrent || 0,
				partial.voice_peak_concurrent || 0
			);
		} else {
			rawData.push({
				date: today,
				totalMinutes: Math.round(partial.voice_total_seconds / 60),
				totalHours: Math.round((partial.voice_total_seconds / 3600) * 10) / 10,
				uniqueUsers: partial.voice_unique_users,
				peakConcurrent: partial.voice_peak_concurrent,
				hasData: true,
			});
		}

		// Replace the busiest-hour counts with the real number of different people.
		const people = await distinctPeopleByLocalDate(db, guildId, days, tzOffset);
		for (const row of rawData) {
			const exact = people.get(row.date);
			if (exact) row.uniqueUsers = exact.voice;
		}

		// Fill in missing dates with zero values so the chart is continuous
		return failedIf(
			didFail(partial),
			fillDateGaps(
				rawData,
				days,
				{ totalMinutes: 0, totalHours: 0, uniqueUsers: 0, peakConcurrent: 0 },
				timezone
			)
		);
	} catch (error) {
		log.error(`Failed to get voice activity chart for guild ${guildId}:`, error);
		return failed([]);
	}
}

/**
 * Get message activity chart data for a specific server.
 * @param {D1Database} db
 * @param {string} guildId
 * @param {'7d'|'30d'} period
 * @returns {Promise<Array<{date: string, messageCount: number, messageUniqueUsers: number}>>}
 */
export async function getMessageActivityChart(db, guildId, period = '30d', timezone = null) {
	if (!db || !guildId) return [];

	const { days, timeRange } = getPeriodRange(period, 30);
	const tzOffset = getTimezoneOffsetSQL(timezone);

	try {
		const result = await db
			.prepare(
				`
SELECT
date,
SUM(message_count) as message_count,
SUM(COALESCE(message_human_count, message_count)) as human_count,
MAX(COALESCE(message_human_unique_users, message_unique_users)) as message_unique_users
FROM ${rollupRows('message_count, message_human_count, message_unique_users, message_human_unique_users', tzOffset)}
      GROUP BY date
      ORDER BY date ASC
    `
			)
			.bind(guildId, timeRange, guildId, timeRange)
			.all();

		// messageCount is people only. Bot messages are reported separately.
		const rawData = (result.results || []).map((row) => ({
			date: row.date,
			messageCount: row.human_count || 0,
			botMessageCount: Math.max((row.message_count || 0) - (row.human_count || 0), 0),
			messageUniqueUsers: row.message_unique_users || 0,
			hasData: true,
		}));

		const today = getTodayDateString(timezone);
		const partial = await getCurrentHourPartialStats(db, guildId);
		const existingToday = rawData.find((r) => r.date === today);
		const partialHuman = partial.message_human_count || 0;
		const partialBots = Math.max((partial.message_count || 0) - partialHuman, 0);
		if (existingToday) {
			existingToday.messageCount += partialHuman;
			existingToday.botMessageCount += partialBots;
		} else {
			rawData.push({
				date: today,
				messageCount: partialHuman,
				botMessageCount: partialBots,
				messageUniqueUsers: 0,
				hasData: true,
			});
		}

		// Replace the busiest-hour counts with the real number of different people.
		const people = await distinctPeopleByLocalDate(db, guildId, days, tzOffset);
		for (const row of rawData) {
			const exact = people.get(row.date);
			if (exact) row.messageUniqueUsers = exact.humanMessages;
		}

		return failedIf(
			didFail(partial),
			fillDateGaps(
				rawData,
				days,
				{ messageCount: 0, botMessageCount: 0, messageUniqueUsers: 0 },
				timezone
			)
		);
	} catch (error) {
		log.error(`Failed to get message activity chart for guild ${guildId}:`, error);
		return failed([]);
	}
}
