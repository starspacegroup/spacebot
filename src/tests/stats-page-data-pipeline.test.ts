/**
 * The statistics page's load pipeline: the slow parts must not stand in front of the queries,
 * and the answer must be shared with other server instances.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { order, mark, wait, sync, aggregate, writeShared } = vi.hoisted(() => {
	const order: string[] = [];
	const mark = (name: string, value: any = {}) =>
		vi.fn(async () => {
			order.push(name);
			return value;
		});
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

	const sync = vi.fn(async () => {
		order.push('sync:start');
		await wait(30);
		order.push('sync:end');
		return { latest: { member_count: 5 }, refreshed: true };
	});
	const aggregate = mark('aggregate', {
		hourly: { periodsProcessed: 0 },
		daily: { periodsProcessed: 0 },
	});
	const writeShared = vi.fn(async () => {});
	return { order, mark, wait, sync, aggregate, writeShared };
});

vi.mock('$lib/db/logger.js', () => ({ log: { info() {}, warn() {}, error() {}, debug() {} } }));
vi.mock('$lib/db/statistics.js', () => ({
	getGuildStatistics: mark('q:statistics', { ok: true }),
	getActivityHeatmap: mark('q', []),
	getCategoryTrends: mark('q', []),
	getRecentAutomationExecutions: mark('q', []),
	getAutomationExecutionHistory: mark('q', {}),
	getTopVoiceUsers: mark('q', []),
	getTopVideoUsers: mark('q', []),
	getTopScreenshareUsers: mark('q', []),
}));
vi.mock('$lib/db/server-stats.js', () => ({
	getServerStatsHistory: mark('q', []),
	getMemberCountChanges: mark('q', {}),
	getPeakMemberCount: mark('q', 0),
	getLatestServerStats: mark('latest', { member_count: 4 }),
	syncServerStatsIfStale: (...a: any[]) => (sync as any)(...a),
}));
vi.mock('$lib/db/stats-aggregation.js', () => ({
	getVoiceActivitySummary: mark('q', {}),
	getMemberGrowthSummary: mark('q', {}),
	getMemberGrowthChart: mark('q', []),
	getVoiceActivityChart: mark('q', []),
	runStatsAggregation: (...a: any[]) => (aggregate as any)(...a),
}));
vi.mock('$lib/db/guild-cache.js', () => ({
	getBoostingMembersFromCache: mark('q', []),
	getRolesFromCache: mark('q', []),
}));
vi.mock('$lib/db/live-voice.js', () => ({ getLiveVoiceChannels: mark('q', { channels: [] }) }));
vi.mock('$lib/server/stats-shared-cache.js', () => ({
	readSharedStats: vi.fn(async () => null),
	writeSharedStats: (...a: any[]) => (writeShared as any)(...a),
}));

import {
	fetchStatsPageLiveData,
	getStatsCacheEntryShared,
	STATS_CACHE,
} from '../lib/server/stats-page-data.js';
import { readSharedStats } from '../lib/server/stats-shared-cache.js';

beforeEach(() => {
	order.length = 0;
	STATS_CACHE.clear();
	vi.clearAllMocks();
});

describe('fetchStatsPageLiveData', () => {
	it('starts the queries without waiting for the Discord refresh or the aggregation', async () => {
		const deferred: Promise<unknown>[] = [];
		const result: any = await fetchStatsPageLiveData(
			{},
			'1'.repeat(18),
			'bot',
			'UTC',
			'30d',
			undefined,
			(w) => deferred.push(w)
		);
		expect(result.success).toBe(true);
		const firstQuery = order.indexOf('q:statistics');
		expect(firstQuery).toBeGreaterThan(-1);
		// The first query started before the refresh finished.
		expect(order.indexOf('sync:end')).toBeGreaterThan(firstQuery);
		// Aggregation comes after every query, and is handed to `defer`.
		const lastQuery = order.lastIndexOf('q');
		expect(order.indexOf('aggregate')).toBeGreaterThan(lastQuery);
		expect(deferred.length).toBeGreaterThanOrEqual(2);
	});

	it('waits for the refresh before answering with the member count', async () => {
		const result: any = await fetchStatsPageLiveData({}, '1'.repeat(18), 'bot', 'UTC', '30d');
		expect(result.data.memberStats.latest).toEqual({ member_count: 5 });
	});

	it('keeps the answer in this instance and in the shared cache', async () => {
		await fetchStatsPageLiveData({}, '1'.repeat(18), 'bot', 'UTC', '30d');
		expect(STATS_CACHE.size).toBe(1);
		await wait(0);
		expect(writeShared).toHaveBeenCalledTimes(1);
	});

	it('does not break the answer when aggregation fails', async () => {
		aggregate.mockRejectedValueOnce(new Error('boom'));
		const result: any = await fetchStatsPageLiveData(
			{},
			'1'.repeat(18),
			'bot',
			'UTC',
			'30d',
			undefined,
			() => {}
		);
		expect(result.success).toBe(true);
	});
});

describe('getStatsCacheEntryShared', () => {
	it('uses another instance’s answer when this one has none, and remembers it', async () => {
		const entry = { cachedAt: Date.now(), data: { statistics: {} } };
		(readSharedStats as any).mockResolvedValueOnce(entry);
		const first = await getStatsCacheEntryShared('k');
		expect(first.hasFreshCache).toBe(true);
		const second = await getStatsCacheEntryShared('k');
		expect(second.cachedEntry).toBe(entry);
		expect(readSharedStats).toHaveBeenCalledTimes(1);
	});

	it('says nothing is cached when neither has it', async () => {
		const r = await getStatsCacheEntryShared('none');
		expect(r.cachedEntry).toBeUndefined();
		expect(r.hasStaleCache).toBe(false);
	});
});
