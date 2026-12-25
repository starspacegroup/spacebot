/**
 * Stats accuracy fixes from the 2026-11-08 audit. The behaviour lives in the SQL,
 * so these run on real SQLite.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createSqliteD1 } from './helpers/sqlite-d1.js';
import {
	distinctPeopleForDay,
	getMemberGrowthChart,
	getMessageActivityChart,
	getVoiceActivityChart,
} from '$lib/db/stats-aggregation.js';
import { getTopVoiceUsers } from '$lib/db/statistics.js';

const SCHEMA =
	fs.readFileSync(path.resolve('migrations/0010_aggregated_stats.sql'), 'utf8') +
	fs.readFileSync(path.resolve('migrations/0009_server_stats.sql'), 'utf8') +
	fs.readFileSync(path.resolve('migrations/0013_server_stats_human_count.sql'), 'utf8') +
	fs.readFileSync(path.resolve('migrations/0099_stats_accuracy.sql'), 'utf8') +
	`CREATE TABLE event_logs (
		id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, event_type TEXT,
		actor_id TEXT, actor_name TEXT, actor_avatar TEXT, actor_discriminator TEXT,
		actor_is_bot INTEGER DEFAULT 0,
		target_id TEXT, target_name TEXT, target_avatar TEXT,
		channel_id TEXT, channel_name TEXT, created_at DATETIME
	);`;

const G = 'g1';
const sql = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const ago = (min: number) => sql(Date.now() - min * 60_000);
/** The start of the current UTC hour: events here are always in the hour in progress. */
const thisHour = () => sql(Math.floor(Date.now() / 3_600_000) * 3_600_000);

function setup() {
	const db = createSqliteD1(SCHEMA);
	const event = (type: string, user: string, bot = 0, at = thisHour(), name = user) =>
		db
			.prepare(
				'INSERT INTO event_logs (guild_id, event_type, actor_id, actor_name, actor_is_bot, created_at) VALUES (?,?,?,?,?,?)'
			)
			.bind(G, type, user, name, bot, at)
			.run();
	const session = (
		user: string,
		joinedMinAgo: number,
		leftMinAgo: number | null,
		bot: number | null = 0
	) =>
		db
			.prepare(
				'INSERT INTO voice_sessions (guild_id, user_id, channel_id, joined_at, left_at, is_bot) VALUES (?,?,?,?,?,?)'
			)
			.bind(
				G,
				user,
				'c1',
				ago(joinedMinAgo),
				leftMinAgo === null ? null : ago(leftMinAgo),
				bot
			)
			.run();
	return { db, event, session };
}

describe('member growth', () => {
	it('counts today once, not twice, and splits out bots', async () => {
		const { db, event } = setup();
		await event('MEMBER_JOIN', 'h1');
		await event('MEMBER_JOIN', 'b1', 1);
		await event('MEMBER_LEAVE', 'h2');
		const rows = await getMemberGrowthChart(db, G, '7d', null);
		const today = rows[rows.length - 1];
		expect(today.joins).toBe(2);
		expect(today.leaves).toBe(1);
		expect(today.joinsHuman).toBe(1);
		expect(today.leavesHuman).toBe(1);
	});
});

describe('the hour in progress', () => {
	it('voice chart includes a visit in progress (the peak query used to throw)', async () => {
		const { db, session } = setup();
		await session('u1', 130, null);
		const rows = await getVoiceActivityChart(db, G, '7d', null);
		const today = rows[rows.length - 1];
		expect(today.totalMinutes).toBeGreaterThanOrEqual(0);
		expect(today.peakConcurrent).toBeGreaterThanOrEqual(1);
	});

	it('a visit in progress still counts in the first second of an hour', async () => {
		const { db, session } = setup();
		await session('u1', 130, null);
		// SQLite's clock, held at exactly HH:00:00.
		const onTheHour = {
			prepare: (query: string) => db.prepare(query.replaceAll("'now'", `'${thisHour()}'`)),
		};
		const rows = await getVoiceActivityChart(onTheHour, G, '7d', null);
		expect(rows[rows.length - 1].peakConcurrent).toBe(1);
	});
});

describe('message chart', () => {
	it('counts people only, reports bots separately, and counts real unique posters', async () => {
		const { db, event } = setup();
		await event('MESSAGE_CREATE', 'h1');
		await event('MESSAGE_CREATE', 'h1');
		await event('MESSAGE_CREATE', 'h2');
		await event('MESSAGE_CREATE', 'b1', 1);
		await event('MESSAGE_CREATE', 'b2', 1);
		const rows = await getMessageActivityChart(db, G, '7d', null);
		const today = rows[rows.length - 1];
		expect(today.messageCount).toBe(3);
		expect(today.botMessageCount).toBe(2);
		expect(today.messageUniqueUsers).toBe(2);
	});

	it('unique posters over a day is the number of people, not the busiest hour', async () => {
		const { db, event } = setup();
		// Three different people post in three different hours of one day.
		await event('MESSAGE_CREATE', 'a', 0, '2026-10-01 01:10:00');
		await event('MESSAGE_CREATE', 'b', 0, '2026-10-01 05:10:00');
		await event('MESSAGE_CREATE', 'c', 0, '2026-10-01 09:10:00');
		await event('MESSAGE_CREATE', 'c', 1, '2026-10-01 10:10:00');
		const d = await distinctPeopleForDay(db, G, '2026-10-01 00:00:00', '2026-10-02 00:00:00');
		expect(d).toEqual({ voice: 0, messages: 3, humanMessages: 3, voiceSeconds: 0 });
	});

	it("counts a day's voice seconds from sessions, cut at the day edges", async () => {
		const { db } = setup();
		// 23:00 to 01:30 next day: one hour on the 1st, 1.5 h on the 2nd. No events, so no hourly rows.
		await db
			.prepare(
				`INSERT INTO voice_sessions (guild_id, user_id, channel_id, channel_name, joined_at, left_at, duration_seconds)
				 VALUES (?, 'u', 'c', 'Chat', '2026-10-01 23:00:00', '2026-10-02 01:30:00', 9000)`
			)
			.bind(G)
			.run();
		const first = await distinctPeopleForDay(
			db,
			G,
			'2026-10-01 00:00:00',
			'2026-10-02 00:00:00'
		);
		const second = await distinctPeopleForDay(
			db,
			G,
			'2026-10-02 00:00:00',
			'2026-10-03 00:00:00'
		);
		expect(first.voiceSeconds).toBe(3600);
		expect(second.voiceSeconds).toBe(5400);
	});
});

describe('top voice users', () => {
	it('adds up sessions, cuts time before the window, and flags bots', async () => {
		const { db, event, session } = setup();
		await event('VOICE_JOIN', 'u1', 0, ago(500), 'Una');
		await event('VOICE_JOIN', 'bot', 1, ago(500), 'Tunes');
		await session('u1', 100, 70); // 30 min
		await session('u1', 50, 40); // 10 min
		await session('bot', 200, 100, 1); // 100 min
		const rows = await getTopVoiceUsers(db, G, 10, '7d');
		const una = rows.find((r: any) => r.actor_id === 'u1');
		const bot = rows.find((r: any) => r.actor_id === 'bot');
		expect(Math.round(una.total_seconds / 60)).toBe(40);
		expect(una.actor_name).toBe('Una');
		expect(una.actor_is_bot).toBe(0);
		expect(bot.actor_is_bot).toBe(1);
	});

	it('a visit that began before the window only counts the part inside it', async () => {
		const { db, session } = setup();
		const dayMin = 24 * 60;
		await session('u1', dayMin + 60, dayMin - 60); // 2 h, half before a 1-day window
		const rows = await getTopVoiceUsers(db, G, 10, '1d');
		expect(Math.round(rows[0].total_seconds / 60)).toBe(60);
	});
});

describe('a database that cannot be read', () => {
	const broken = {
		prepare() {
			throw new Error('D1 is overloaded');
		},
	};

	it('marks empty answers as failed, so they are not shown or cached as real zeros', async () => {
		const { didFail } = await import('$lib/db/load-failed.js');
		expect(didFail(await getVoiceActivityChart(broken, G, '7d', null))).toBe(true);
		expect(didFail(await getMessageActivityChart(broken, G, '7d', null))).toBe(true);
		expect(didFail(await getMemberGrowthChart(broken, G, '7d', null))).toBe(true);
		expect(didFail(await getTopVoiceUsers(broken, G, 10, '7d'))).toBe(true);
	});

	it('does not mark a real, empty answer', async () => {
		const { didFail } = await import('$lib/db/load-failed.js');
		const { db } = setup();
		expect(didFail(await getTopVoiceUsers(db, G, 10, '7d'))).toBe(false);
		expect(didFail(await getMemberGrowthChart(db, G, '7d', null))).toBe(false);
	});

	it('the mark does not leak into JSON', async () => {
		const { failed } = await import('$lib/db/load-failed.js');
		expect(JSON.stringify(failed([1, 2]))).toBe('[1,2]');
		expect(JSON.stringify(failed({ a: 1 }))).toBe('{"a":1}');
	});
});

describe('stale voice sessions', () => {
	it('a missed leave is capped at 24 hours, not the full age', async () => {
		const { closeStaleVoiceSessions } = await import('$lib/db/stats-aggregation.js');
		const { db, session } = setup();
		await session('u1', 3 * 24 * 60, null); // joined three days ago, never closed
		await closeStaleVoiceSessions(db, G);
		const row = await db
			.prepare('SELECT duration_seconds, left_at FROM voice_sessions')
			.first();
		expect(row.duration_seconds).toBe(86400);
	});
});

describe('period asked for in the URL', () => {
	it('only serves ranges the page offers and the plan allows', async () => {
		const { normalizeStatsPeriod } = await import('$lib/server/stats-page-data.js');
		expect(normalizeStatsPeriod('7d', 30)).toBe('7d');
		expect(normalizeStatsPeriod('365d', 30)).toBe('30d');
		expect(normalizeStatsPeriod('365d', null)).toBe('365d');
		expect(normalizeStatsPeriod('13d', null)).toBe('30d');
		expect(normalizeStatsPeriod('<script>', null)).toBe('30d');
		expect(normalizeStatsPeriod(null, 7)).toBe('7d');
	});
});

describe('member count nudges', () => {
	it('a raid of joins loses none, and a nudge does not look like a fresh Discord reading', async () => {
		const { updateMemberCount, getLastDiscordReadingAt, getLatestServerStats } =
			await import('$lib/db/server-stats.js');
		const { db } = setup();
		await db
			.prepare(
				"INSERT INTO server_stats (guild_id, member_count, bot_count, human_count, recorded_at) VALUES (?, 100, 10, 90, '2026-01-01 00:00:00')"
			)
			.bind(G)
			.run();
		await Promise.all([
			updateMemberCount(db, G, 'join'),
			updateMemberCount(db, G, 'join'),
			updateMemberCount(db, G, 'join', true),
			updateMemberCount(db, G, 'leave'),
		]);
		const latest = await getLatestServerStats(db, G);
		expect(latest.member_count).toBe(102);
		expect(latest.bot_count).toBe(11);
		expect(latest.human_count).toBe(91);
		// Only the Discord reading counts as the last check.
		expect(await getLastDiscordReadingAt(db, G)).toBe('2026-01-01 00:00:00');
	});

	it('refuses to guess when there is no baseline', async () => {
		const { updateMemberCount } = await import('$lib/db/server-stats.js');
		const { db } = setup();
		expect((await updateMemberCount(db, G, 'join')).success).toBe(false);
	});
});
