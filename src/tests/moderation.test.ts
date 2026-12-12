import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
	MAX_TIMEOUT_MINUTES,
	explainDiscordError,
	performModeration,
	validateModeration,
} from '../lib/server/moderation.js';

const ME = '100000000000000009';
const THEM = '400000000000000001';

describe('validateModeration', () => {
	it('never lets a moderator act on themselves', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('timeout', 'untimeout', 'kick', 'ban', 'unban'),
				(action) => {
					const r = validateModeration({ action, user_id: ME, minutes: 10 }, ME);
					expect(r.ok).toBe(false);
				}
			)
		);
	});

	it('only accepts timeouts of 1 to 28 days, in whole minutes', () => {
		fc.assert(
			fc.property(fc.integer({ min: -5, max: 50000 }), (minutes) => {
				const r = validateModeration({ action: 'timeout', user_id: THEM, minutes }, ME);
				expect(r.ok).toBe(minutes >= 1 && minutes <= MAX_TIMEOUT_MINUTES);
			})
		);
		expect(validateModeration({ action: 'timeout', user_id: THEM, minutes: 1.5 }, ME).ok).toBe(
			false
		);
	});

	it('limits ban message deletion to 0 to 7 days', () => {
		fc.assert(
			fc.property(fc.integer({ min: -3, max: 12 }), (days) => {
				const r = validateModeration(
					{ action: 'ban', user_id: THEM, delete_days: days },
					ME
				);
				expect(r.ok).toBe(days >= 0 && days <= 7);
			})
		);
	});

	it('needs a reason for a warning', () => {
		expect(validateModeration({ action: 'warn', user_id: THEM }, ME).ok).toBe(false);
		expect(validateModeration({ action: 'warn', user_id: THEM, reason: ' x ' }, ME).ok).toBe(
			true
		);
	});

	it('rejects unknown actions and bad ids, and trims the reason', () => {
		expect(validateModeration({ action: 'nuke', user_id: THEM }, ME).ok).toBe(false);
		expect(validateModeration({ action: 'kick', user_id: 'abc' }, ME).ok).toBe(false);
		expect(validateModeration(null, ME).ok).toBe(false);
		const r: any = validateModeration(
			{ action: 'kick', user_id: THEM, reason: `  ${'x'.repeat(900)} ` },
			ME
		);
		expect(r.value.reason).toHaveLength(400);
	});
});

// The audit log shows the bot, so the reason also says who asked.
const WHY = 'why (via the SpaceBot dashboard)';

describe('performModeration', () => {
	const rest = () => ({
		members: { timeout: vi.fn(), kick: vi.fn() },
		bans: { add: vi.fn(), remove: vi.fn() },
	});

	it('sends each action to the right Discord call', async () => {
		const r = rest();
		const base = { userId: THEM, reason: 'why', minutes: 15, deleteDays: 2 };
		await performModeration(r, 'g', { ...base, action: 'timeout' });
		await performModeration(r, 'g', { ...base, action: 'untimeout' });
		await performModeration(r, 'g', { ...base, action: 'kick' });
		await performModeration(r, 'g', { ...base, action: 'ban' });
		await performModeration(r, 'g', { ...base, action: 'unban' });
		expect(r.members.timeout).toHaveBeenNthCalledWith(1, 'g', THEM, 15, WHY);
		expect(r.members.timeout).toHaveBeenNthCalledWith(2, 'g', THEM, 0, WHY);
		expect(r.members.kick).toHaveBeenCalledWith('g', THEM, WHY);
		expect(r.bans.add).toHaveBeenCalledWith('g', THEM, {
			reason: WHY,
			deleteMessageSeconds: 172800,
		});
		expect(r.bans.remove).toHaveBeenCalledWith('g', THEM, WHY);
	});
});

describe('explainDiscordError', () => {
	it('says what a 403 means', () => {
		expect(explainDiscordError({ status: 403 }).message).toMatch(/role must be above/);
		expect(explainDiscordError({ status: 404 }).status).toBe(404);
	});
});

vi.mock('../lib/server/guild-admin-access.js', () => ({
	refuseUnlessGuildAdmin: async () => null,
}));
const OWNER = '100000000000000001';
const rest = {
	members: {
		kick: vi.fn(async () => null),
		// The moderator (ME) has a role at position 5; THEM has one at 2.
		fetch: vi.fn(async (_g: string, id: string) => ({
			roles: id === '100000000000000009' ? ['r5'] : ['r2'],
		})),
	},
	guilds: {
		fetch: vi.fn(async () => ({
			owner_id: OWNER,
			roles: [
				{ id: 'r5', permissions: String(1 << 1), position: 5 },
				{ id: 'r2', permissions: '0', position: 2 },
			],
		})),
	},
};
vi.mock('../lib/discord/rest-client.js', () => ({ createDiscordRestClient: () => rest }));
const logged: any[] = [];
vi.mock('../lib/db/warnings.js', () => ({
	addWarning: async () => ({ success: true, id: 1 }),
	warningCounts: async () => new Map(),
	listWarnings: async () => [],
}));
vi.mock('../lib/db/logger.js', () => ({
	logEvent: async (_d: any, e: any) => void logged.push(e),
}));

describe('POST moderate', () => {
	const asModerator = (perm: bigint, modPos = 5) => {
		rest.guilds.fetch.mockResolvedValueOnce({
			owner_id: OWNER,
			roles: [
				{ id: 'r5', permissions: String(perm), position: modPos },
				{ id: 'r2', permissions: '0', position: 2 },
			],
		});
	};

	const call = async (origin: string | null, body: any) => {
		const { POST } = await import('../routes/api/admin/[serverId]/moderate/+server.js');
		return (POST as any)({
			params: { serverId: '100000000000000001' },
			cookies: { get: (k: string) => ({ discord_user_id: ME, discord_username: 'mod' })[k] },
			platform: { env: { DB: {}, DISCORD_BOT_TOKEN: 't' } },
			request: {
				headers: { get: (h: string) => (h.toLowerCase() === 'origin' ? origin : null) },
				json: async () => body,
			},
			url: new URL('http://x/api/admin/1/moderate'),
		});
	};

	it('refuses a cross-origin request', async () => {
		const res = await call('http://evil.example', { action: 'kick', user_id: THEM });
		expect(res.status).toBe(403);
		expect(rest.members.kick).not.toHaveBeenCalled();
	});

	it('refuses a moderator without the Discord permission, though they can open the dashboard', async () => {
		rest.members.kick.mockClear();
		asModerator(0n);
		const res = await call('http://x', { action: 'kick', user_id: THEM });
		expect(res.status).toBe(403);
		expect(rest.members.kick).not.toHaveBeenCalled();
	});

	it('refuses to act on someone whose highest role is not below theirs', async () => {
		rest.members.kick.mockClear();
		asModerator(2n, 2);
		const res = await call('http://x', { action: 'kick', user_id: THEM });
		expect(res.status).toBe(403);
		expect((await res.json()).error).toMatch(/same as or above/);
		expect(rest.members.kick).not.toHaveBeenCalled();
	});

	it('never acts on the server owner', async () => {
		rest.members.kick.mockClear();
		asModerator(2n);
		const res = await call('http://x', { action: 'kick', user_id: OWNER });
		expect(res.status).toBe(403);
		expect(rest.members.kick).not.toHaveBeenCalled();
	});

	it('acts and writes the action to the logs, with who did it', async () => {
		asModerator(2n);
		const res = await call('http://x', { action: 'kick', user_id: THEM, reason: 'spam' });
		expect(res.status).toBe(200);
		expect(rest.members.kick).toHaveBeenCalledWith(
			'100000000000000001',
			THEM,
			expect.stringMatching(/^spam \(.*via the SpaceBot dashboard\)$/)
		);
		expect(logged[0]).toMatchObject({
			event_type: 'MEMBER_KICK',
			actor_id: ME,
			target_id: THEM,
			details: { source: 'dashboard', reason: 'spam' },
		});
	});

	it('records a warning without calling Discord to punish anyone', async () => {
		rest.members.kick.mockClear();
		asModerator(1n << 40n);
		const res = await call('http://x', { action: 'warn', user_id: THEM, reason: 'be nice' });
		expect(res.status).toBe(200);
		expect(rest.members.kick).not.toHaveBeenCalled();
		expect(logged.at(-1)).toMatchObject({ event_type: 'MEMBER_WARN', target_id: THEM });
	});

	it('refuses to act on yourself before touching Discord', async () => {
		rest.members.kick.mockClear();
		const res = await call('http://x', { action: 'kick', user_id: ME });
		expect(res.status).toBe(400);
		expect(rest.members.kick).not.toHaveBeenCalled();
	});
});
