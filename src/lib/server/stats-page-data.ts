import { log } from '$lib/db/logger.js';
import {
	getGuildStatistics,
	getActivityHeatmap,
	getCategoryTrends,
	getRecentAutomationExecutions,
	getAutomationExecutionHistory,
	getTopVoiceUsers,
	getTopVideoUsers,
	getTopScreenshareUsers,
} from '$lib/db/statistics.js';
import {
	getServerStatsHistory,
	getMemberCountChanges,
	getPeakMemberCount,
	getLatestServerStats,
	syncServerStatsIfStale,
} from '$lib/db/server-stats.js';
import {
	getVoiceActivitySummary,
	getMemberGrowthSummary,
	getMemberGrowthChart,
	getVoiceActivityChart,
	runStatsAggregation,
} from '$lib/db/stats-aggregation.js';
import { getBoostingMembersFromCache, getRolesFromCache } from '$lib/db/guild-cache.js';
import { getLiveVoiceChannels } from '$lib/db/live-voice.js';
import { runLimited } from '$lib/server/run-limited.js';
import { didFail } from '$lib/db/load-failed.js';
import { readSharedStats, writeSharedStats } from '$lib/server/stats-shared-cache.js';

// Shared by the admin/[serverId]/stats page load (cache-read path) and the
// /api/admin/[serverId]/stats-data endpoint (the client-side fetch that
// replaces the old goto(invalidateAll) hotload — see that route for why).
/**
 * How many of the page's queries run at once. D1 takes one at a time, so a higher
 * number only lines other requests up behind these (see run-limited.ts).
 */
const STATS_QUERY_CONCURRENCY = 3;

/** The ranges the page offers. Anything else is not a range we serve (or cache). */
export const STATS_PERIOD_DAYS = [1, 7, 30, 90, 180, 365];

/**
 * Turn what the URL asked for into a range the plan allows. An unknown value, or one longer
 * than the plan keeps stats for, becomes 30d (or the longest allowed) instead of a new cache key.
 * `retentionDays` null or undefined means no limit.
 */
export function normalizeStatsPeriod(requested, retentionDays) {
	const allowed = STATS_PERIOD_DAYS.filter(
		(days) => retentionDays === null || retentionDays === undefined || days <= retentionDays
	);
	const days = Number.parseInt(String(requested ?? '').replace(/d$/, ''), 10);
	if (/^\d+d$/.test(String(requested)) && allowed.includes(days)) return `${days}d`;
	if (allowed.includes(30)) return '30d';
	return `${allowed[allowed.length - 1] ?? 1}d`;
}

export const STATS_CACHE_FRESH_MS = 30 * 1000;
/** How old an answer may be and still be shown while a new one is worked out. */
export const STATS_CACHE_STALE_MS = 24 * 60 * 60 * 1000;
export const STATS_CACHE = ((globalThis as any).__spacebotStatsPageCache ||= new Map());

export function statsCacheKey(serverId, selectedPeriod, timezone) {
	return `${serverId}:${selectedPeriod}:${timezone || 'utc'}`;
}

export function getStatsCacheEntry(cacheKey) {
	const cachedEntry = STATS_CACHE.get(cacheKey);
	const cacheAgeMs = cachedEntry ? Date.now() - cachedEntry.cachedAt : Number.POSITIVE_INFINITY;
	return {
		cachedEntry,
		hasFreshCache: cacheAgeMs <= STATS_CACHE_FRESH_MS,
		hasStaleCache: cacheAgeMs <= STATS_CACHE_STALE_MS,
	};
}

/**
 * The same lookup, falling back to the cache shared by every instance when this one has
 * nothing. What it finds is copied into this instance's memory.
 */
export async function getStatsCacheEntryShared(cacheKey) {
	const local = getStatsCacheEntry(cacheKey);
	if (local.cachedEntry) return local;
	const shared = await readSharedStats(cacheKey);
	if (shared) STATS_CACHE.set(cacheKey, shared);
	return getStatsCacheEntry(cacheKey);
}

/**
 * Run the full set of Discord API calls, stats aggregation, and ~18 D1
 * queries behind the per-server Statistics page, then cache the result.
 * Skips the forced multi-day repair window on aggregation — that's an
 * interactive-load-path optimization; the background cron keeps it fully
 * accurate over time.
 */
export async function fetchStatsPageLiveData(
	db,
	serverId,
	botToken,
	timezone,
	selectedPeriod,
	signal?: AbortSignal,
	/** Keeps work running after the response is sent (`platform.context.waitUntil`). */
	defer?: (work: Promise<unknown>) => void
) {
	try {
		const background = (work: Promise<unknown>) => {
			const safe = work.catch((error) => log.warn(`[Stats] Background work failed:`, error));
			if (defer) defer(safe);
		};

		// The Discord refresh is a network call, not a database one, so it runs alongside the
		// queries instead of in front of them. The member-count query waits for it below.
		const syncing = getLatestServerStats(db, serverId).then(async (existingStats) => ({
			existingStats,
			syncedStats: await syncServerStatsIfStale(db, serverId, botToken, { existingStats }),
		}));
		// Rejections are handled where it is awaited; this keeps an early one from being unhandled.
		syncing.catch(() => {});

		// Folding the latest readings into the summary tables is for the next visit. It used to
		// run before the queries and was most of the wait on a cold load. It starts only once
		// the queries are done, so it never competes with them for the database.
		const aggregate = () =>
			runStatsAggregation(db, serverId, { repair: false }).then((aggregationResult) => {
				if (
					aggregationResult.hourly.periodsProcessed > 0 ||
					aggregationResult.daily.periodsProcessed > 0
				) {
					log.info(
						`[Stats] On-demand aggregation for ${serverId}: ${aggregationResult.hourly.periodsProcessed} hourly, ${aggregationResult.daily.periodsProcessed} daily periods`
					);
				}
			});

		const [
			statistics,
			heatmapData,
			categoryTrends,
			recentExecutions,
			automationHistory,
			memberStats,
			memberHistory,
			voiceActivity,
			memberGrowth,
			memberGrowthChartData,
			voiceActivityChartData,
			topVoiceUsers,
			topVideoUsers,
			topScreenshareUsers,
			topBoosters,
			cachedRoles,
			liveVoiceSnapshot,
		] = await runLimited<any>(
			[
				() => getGuildStatistics(db, serverId, timezone, selectedPeriod),
				() => getActivityHeatmap(db, serverId, timezone, selectedPeriod),
				() => getCategoryTrends(db, serverId, timezone, selectedPeriod),
				() => getRecentAutomationExecutions(db, serverId, 15),
				() => getAutomationExecutionHistory(db, serverId, timezone),
				() =>
					Promise.all([
						syncing.then(
							({ existingStats, syncedStats }) => syncedStats.latest ?? existingStats
						),
						getMemberCountChanges(db, serverId, timezone),
						getPeakMemberCount(db, serverId, selectedPeriod),
					]).then(([latest, changes, peak]) => ({ latest, changes, peak })),
				() =>
					getServerStatsHistory(db, serverId, {
						period: selectedPeriod,
						granularity: 'daily',
						timezone,
					}),
				() => getVoiceActivitySummary(db, serverId, selectedPeriod),
				() => getMemberGrowthSummary(db, serverId, selectedPeriod),
				() => getMemberGrowthChart(db, serverId, selectedPeriod, timezone),
				() => getVoiceActivityChart(db, serverId, selectedPeriod, timezone),
				() => getTopVoiceUsers(db, serverId, 25, selectedPeriod),
				() => getTopVideoUsers(db, serverId, 25, selectedPeriod),
				() => getTopScreenshareUsers(db, serverId, 25, selectedPeriod),
				() => getBoostingMembersFromCache(db, serverId, 50),
				() =>
					getRolesFromCache(db, serverId).catch((rolesError) => {
						log.warn(
							`[Stats] Failed to fetch cached roles for ${serverId}:`,
							rolesError
						);
						return [];
					}),
				() =>
					getLiveVoiceChannels(db, serverId).catch((liveVoiceError) => {
						log.warn(
							`[Stats] Failed to fetch live voice snapshot for ${serverId}:`,
							liveVoiceError
						);
						return {
							channels: [],
							totalUsers: 0,
							totalChannels: 0,
							activeCameras: 0,
							activeStreams: 0,
							updatedAt: null,
						};
					}),
			],
			STATS_QUERY_CONCURRENCY,
			signal
		);

		background(aggregate());

		// The database refused the main statistics query (for example "D1 is overloaded").
		// Do not cache that as if it were the answer; let the page say it could not load.
		if ((statistics as any)?.loadFailed) {
			return { success: false, error: new Error('statistics query failed') };
		}

		const data = {
			statistics,
			heatmapData,
			categoryTrends,
			recentExecutions,
			automationHistory,
			memberStats,
			memberHistory,
			voiceActivity,
			memberGrowth,
			memberGrowthChartData,
			voiceActivityChartData,
			topVoiceUsers,
			topVideoUsers,
			topScreenshareUsers,
			topBoosters,
			cachedRoles,
			liveVoiceSnapshot,
		};

		// A part that could not read the database is empty, not zero. Say which ones, and keep
		// the answer out of the cache so the next load tries again.
		const failedParts = Object.entries(data)
			.filter(([, value]) => didFail(value))
			.map(([key]) => key);
		if (failedParts.length > 0) {
			log.warn(`[Stats] Not caching ${serverId}: could not load ${failedParts.join(', ')}`);
			return { success: true, data: { ...data, failedParts } };
		}

		const key = statsCacheKey(serverId, selectedPeriod, timezone);
		const entry = { cachedAt: Date.now(), data };
		STATS_CACHE.set(key, entry);
		background(writeSharedStats(key, entry));

		return { success: true, data };
	} catch (error) {
		log.error('Failed to fetch statistics:', error);
		return { success: false, error };
	}
}
