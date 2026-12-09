import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	superAdmin: false,
	verify: { authorized: false, guild: null as any },
}));
vi.mock('$lib/server/superadmin-guard.js', () => ({ checkIsSuperAdmin: () => h.superAdmin }));
vi.mock('$lib/discord/guilds.js', () => ({
	verifyGuildAdmin: async () => h.verify,
	hasFullAdminPermission: (g: any) =>
		!!g && (g.owner || (BigInt(g.permissions || 0) & 8n) !== 0n),
}));

import { requireFullAdmin } from '../lib/server/token-admin.js';
import { sendAnnouncements } from '../lib/server/token-announce.js';

const ev = (user: string | undefined) => ({
	cookies: { get: (k: string) => (k === 'discord_user_id' ? user : 'token') },
	platform: {},
	params: { serverId: '900000000000000001' },
});

beforeEach(() => {
	h.superAdmin = false;
	h.verify = { authorized: false, guild: null };
});

describe('requireFullAdmin (token actions)', () => {
	it('refuses someone who is not signed in', async () => {
		expect((await requireFullAdmin(ev(undefined)))?.status).toBe(401);
	});

	it('refuses Manage Server without Administrator (the hook alone would let them in)', async () => {
		h.verify = { authorized: true, guild: { permissions: String(1n << 5n) } };
		expect((await requireFullAdmin(ev('1')))?.status).toBe(403);
	});

	it('refuses someone with no access to the server', async () => {
		expect((await requireFullAdmin(ev('1')))?.status).toBe(403);
	});

	it('lets in an Administrator, the owner, and a superadmin', async () => {
		h.verify = { authorized: true, guild: { permissions: '8' } };
		expect(await requireFullAdmin(ev('1'))).toBeNull();
		h.verify = { authorized: true, guild: { owner: true, permissions: '0' } };
		expect(await requireFullAdmin(ev('1'))).toBeNull();
		h.verify = { authorized: false, guild: null };
		h.superAdmin = true;
		expect(await requireFullAdmin(ev('1'))).toBeNull();
	});
});

describe('announcements', () => {
	it('say nothing when the token announces nothing, even with a channel set', async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			'fetch',
			async (u: string) => (calls.push(u), new Response('{}', { status: 200 }))
		);
		const db = { prepare: () => ({ bind: () => ({ first: async () => ({ ok: 1 }) }) }) };
		const award: any = {
			guildId: '1',
			userId: '123456789012345678',
			userName: 'x',
			amount: 1,
			before: 0,
			after: 1,
			reason: 'manual',
			token: {
				id: 1,
				name: 'Star',
				plural: 'Stars',
				emoji: '',
				announceMode: 'off',
				announceChannelId: '555555555555555555',
				dmMember: true,
				announceText: '',
				milestones: [],
			},
		};
		expect(await sendAnnouncements(db, 'tok', [award])).toBe(0);
		expect(calls).toEqual([]);
		vi.unstubAllGlobals();
	});
});
