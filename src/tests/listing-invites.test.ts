import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { createBotInvite, listBotInvites, revokeBotInvite } from '../lib/discord/invites.js';

const G = '111111111111111111';
const OTHER = '222222222222222222';
const BOT = '999999999999999999';

const h = vi.hoisted(() => ({
	admin: { authorized: true, full: true },
	listing: { invite_url: '' } as any,
}));
vi.mock('$lib/discord/guilds.js', () => ({
	verifyGuildAdmin: async () => ({ authorized: h.admin.authorized, guild: {} }),
	hasFullAdminPermission: () => h.admin.full,
}));
vi.mock('$lib/db/guild-metadata.js', () => ({ getGuildMetadata: async () => null }));
vi.mock('$lib/server/rate-limit.js', () => ({ consumeQuota: async () => true }));

import { GET, POST, DELETE } from '../routes/api/admin/[serverId]/listing/invite/+server.js';

type Invite = { code: string; guild: string; by: string; uses?: number };
let invites: Invite[] = [];
let writes: string[] = [];

/** A small Discord: invites belong to a guild, and each guild has one text channel. */
function discord() {
	vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
		const path = url.replace('https://discord.com/api/v10', '');
		const method = init.method || 'GET';
		const ok = (body: any) => ({ ok: true, status: 200, json: async () => body });
		if (path === '/users/@me') return ok({ id: BOT });
		let m = path.match(/^\/guilds\/(\d+)\/invites$/);
		if (m) {
			return ok(
				invites
					.filter((i) => i.guild === m![1])
					.map((i) => ({ code: i.code, uses: i.uses ?? 0, inviter: { id: i.by } }))
			);
		}
		m = path.match(/^\/guilds\/(\d+)\/channels$/);
		if (m) return ok([{ id: `c${m[1]}`, name: 'welcome', type: 0 }]);
		writes.push(`${method} ${path}`);
		if (method === 'POST') return ok({ code: 'fresh', uses: 0 });
		invites = invites.filter((i) => `/invites/${i.code}` !== path);
		return ok({});
	});
}

beforeEach(() => {
	h.admin = { authorized: true, full: true };
	h.listing = { invite_url: '' };
	writes = [];
	invites = [
		{ code: 'ours', guild: G, by: BOT, uses: 7 },
		{ code: 'theirs', guild: G, by: '5', uses: 3 },
		{ code: 'elsewhere', guild: OTHER, by: BOT },
	];
	discord();
});
afterEach(() => vi.unstubAllGlobals());

describe('bot invites', () => {
	it('lists only what the bot made in this server, with its uses', async () => {
		const r = await listBotInvites('t', G);
		expect(r.value!.map((i) => [i.code, i.uses])).toEqual([['ours', 7]]);
	});

	it('refuses a channel of another server', async () => {
		const r = await createBotInvite('t', G, { channelId: `c${OTHER}` });
		expect(r).toMatchObject({ ok: false, status: 400 });
		expect(writes).toEqual([]);
	});

	it('makes the invite in the chosen channel', async () => {
		const r = await createBotInvite('t', G, { channelId: `c${G}` });
		expect(r.value).toMatchObject({ code: 'fresh', channelName: 'welcome' });
		expect(writes).toEqual([`POST /channels/c${G}/invites`]);
	});

	it('property: revoke deletes only an invite the bot made in that server', async () => {
		const code = fc.constantFrom('a', 'b', 'c', 'd');
		const invite = fc.record({
			code,
			guild: fc.constantFrom(G, OTHER),
			by: fc.constantFrom(BOT, '5'),
		});
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(invite, { selector: (i) => i.code }),
				code,
				async (all, target) => {
					invites = all;
					writes = [];
					const allowed = all.some(
						(i) => i.code === target && i.guild === G && i.by === BOT
					);
					const r = await revokeBotInvite('t', G, target);
					expect(r.ok).toBe(allowed);
					expect(writes).toEqual(allowed ? [`DELETE /invites/${target}`] : []);
				}
			)
		);
	});
});

describe('the invite endpoint', () => {
	const event = (body?: unknown, user: string | undefined = '123') => ({
		params: { serverId: G },
		cookies: { get: (n: string) => (n === 'discord_user_id' ? user : 't') },
		platform: {
			env: {
				DISCORD_BOT_TOKEN: 't',
				DB: {
					prepare: () => ({
						bind: () => ({
							first: async () => {
								if (h.listing === null) throw new Error('db down');
								return { total: 9, recent: 4, ...h.listing };
							},
						}),
					}),
				},
			},
		},
		request: { json: async () => body ?? {} },
	});

	it('refuses anyone who is not a full administrator, on every method', async () => {
		for (const admin of [
			{ authorized: false, full: false },
			{ authorized: true, full: false },
		]) {
			h.admin = admin;
			for (const run of [GET, POST, DELETE]) {
				expect((await run(event({ code: 'ours' }))).status).toBe(403);
			}
		}
		expect((await GET(event(undefined, ''))).status).toBe(401);
		expect(writes).toEqual([]);
	});

	it('gives no press count before the first counted day', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T12:00:00Z') });
		expect((await (await GET(event())).json()).presses).toBeNull();
		vi.useRealTimers();
	});

	it('returns invites, channels and Join presses', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T12:00:00Z') });
		const body = await (await GET(event())).json();
		expect(body.invites.map((i: any) => i.code)).toEqual(['ours']);
		expect(body.channels).toEqual([{ id: `c${G}`, name: 'welcome' }]);
		expect(body.presses).toEqual({ total: 9, recent: 4 });
		vi.useRealTimers();
	});

	it('deletes nothing when the listing cannot be read', async () => {
		h.listing = null;
		expect((await DELETE(event({ code: 'ours' }))).status).toBe(503);
		expect(writes).toEqual([]);
	});

	it('keeps the invite the listing uses', async () => {
		h.listing = { invite_url: 'https://discord.gg/ours' };
		expect((await DELETE(event({ code: 'ours' }))).status).toBe(409);
		expect(writes).toEqual([]);
		h.listing = { invite_url: 'https://discord.gg/other' };
		expect((await DELETE(event({ code: 'ours' }))).status).toBe(200);
		expect(writes).toEqual(['DELETE /invites/ours']);
	});
});
