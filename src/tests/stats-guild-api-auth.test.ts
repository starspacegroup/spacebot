/**
 * GET /api/stats/[guildId] returns a server's member counts and history, and a
 * Discord server ID is not a secret. Only that server's admins (or a superadmin,
 * or a caller holding the cron/internal key) may read it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fc from 'fast-check';

const getServerStatsHistory = vi.fn(async (..._args: unknown[]) => []);
const refuseUnlessGuildAdmin = vi.fn();

vi.mock('$lib/db/server-stats.js', () => ({
	recordServerStats: vi.fn(),
	fetchGuildStatsFromDiscord: vi.fn(),
	getServerStatsHistory: (...a: unknown[]) => getServerStatsHistory(...a),
	getMemberCountChanges: vi.fn(async () => ({ current: 42 })),
	getPeakMemberCount: vi.fn(async () => ({ peak: 50, peakDate: null })),
	getLatestServerStats: vi.fn(async () => null),
}));
vi.mock('$lib/server/guild-admin-access.js', () => ({
	refuseUnlessGuildAdmin: (...a: unknown[]) => refuseUnlessGuildAdmin(...a),
}));
vi.mock('$lib/log.js', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { GET } from '../routes/api/stats/[guildId]/+server.js';

const env = { CRON_SECRET: 'sekret', INTERNAL_API_KEY: 'inside', DB: {} };

function get(headers: Record<string, string> = {}) {
	return GET({
		params: { guildId: 'g1' },
		url: new URL('http://localhost/api/stats/g1'),
		request: new Request('http://localhost/api/stats/g1', { headers }),
		cookies: { get: () => undefined },
		platform: { env },
	} as any);
}

beforeEach(() => {
	getServerStatsHistory.mockClear();
	refuseUnlessGuildAdmin.mockReset();
	refuseUnlessGuildAdmin.mockResolvedValue({ status: 401, error: 'Unauthorized' });
});

describe('stats GET access', () => {
	it('refuses a visitor who is not signed in, without reading the database', async () => {
		const res = await get();
		expect(res.status).toBe(401);
		expect(getServerStatsHistory).not.toHaveBeenCalled();
	});

	it('refuses a signed-in user who does not administer the server', async () => {
		refuseUnlessGuildAdmin.mockResolvedValue({ status: 403, error: 'Forbidden' });
		const res = await get();
		expect(res.status).toBe(403);
		expect(getServerStatsHistory).not.toHaveBeenCalled();
	});

	it('answers an admin of that server', async () => {
		refuseUnlessGuildAdmin.mockResolvedValue(null);
		const res = await get();
		expect(res.status).toBe(200);
		expect((await res.json()).current.memberCount).toBe(42);
		expect(refuseUnlessGuildAdmin.mock.calls[0][0]).toBe('g1');
	});

	for (const key of ['sekret', 'inside']) {
		it(`answers a caller holding the ${key} key`, async () => {
			const res = await get({ Authorization: `Bearer ${key}` });
			expect(res.status).toBe(200);
		});
	}

	it('refuses every other bearer token', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.stringMatching(/^[!-~]{1,40}$/).filter((t) => t !== 'sekret' && t !== 'inside'),
				async (token) => {
					const res = await get({ Authorization: `Bearer ${token}` });
					expect(res.status).toBe(401);
				}
			)
		);
	});
});
