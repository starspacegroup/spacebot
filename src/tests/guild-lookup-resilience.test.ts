/**
 * "Discord did not answer" must not read as "you are not an admin here". A cold server that
 * hit a rate limit used to answer 403 to a real admin, which the dashboard showed as a
 * failed load that went away on refresh.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { refuseUnlessGuildAdmin } from '../lib/server/guild-admin-access.js';

const GUILD = '100000000000000001';
const ADMIN = 0x8;
let n = 0;
const cookiesFor = (id = '5') => {
	const token = `tok-${++n}`;
	return { get: (k: string) => ({ discord_user_id: id, discord_access_token: token })[k] } as any;
};
const platform = (bot: string) => ({ env: { DISCORD_BOT_TOKEN: bot, ADMIN_USER_IDS: '' } });
const guilds = (ids: string[]) =>
	Response.json(ids.map((id) => ({ id, permissions: String(ADMIN), owner: false })));

afterEach(() => vi.unstubAllGlobals());

describe('refuseUnlessGuildAdmin when Discord misbehaves', () => {
	it('says try again (503), not forbidden, when Discord fails and nothing is remembered', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('nope', { status: 500 }))
		);
		const r = await refuseUnlessGuildAdmin(GUILD, cookiesFor(), platform('bot-a'));
		expect(r?.status).toBe(503);
	});

	it('says try again when the network throws', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new Error('offline');
			})
		);
		const r = await refuseUnlessGuildAdmin(GUILD, cookiesFor(), platform('bot-b'));
		expect(r?.status).toBe(503);
	});

	it('still refuses a real stranger with 403', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => guilds([]))
		);
		const r = await refuseUnlessGuildAdmin(GUILD, cookiesFor(), platform('bot-c'));
		expect(r?.status).toBe(403);
	});

	it('retries a rate limit once and lets the admin in', async () => {
		let calls = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				calls++;
				return calls <= 2
					? new Response('slow down', { status: 429, headers: { 'retry-after': '0.01' } })
					: guilds([GUILD]);
			})
		);
		// The user list and the bot list each hit the limit once, then succeed.
		const r = await refuseUnlessGuildAdmin(GUILD, cookiesFor(), platform('bot-d'));
		expect(r).toBeNull();
	});

	it('does not retry an answer that will not change', async () => {
		const fetchMock = vi.fn(async () => new Response('no', { status: 401 }));
		vi.stubGlobal('fetch', fetchMock);
		const r = await refuseUnlessGuildAdmin(GUILD, cookiesFor(), platform('bot-e'));
		expect(r?.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(2); // one try each for the user and the bot list
	});

	it('shares one Discord call between requests made together', async () => {
		const fetchMock = vi.fn(async () => guilds([GUILD]));
		vi.stubGlobal('fetch', fetchMock);
		const cookies = cookiesFor();
		const results = await Promise.all(
			Array.from({ length: 6 }, () =>
				refuseUnlessGuildAdmin(GUILD, cookies, platform('bot-f'))
			)
		);
		expect(results.every((r) => r === null)).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2); // user list once, bot list once
	});

	it('lets a superadmin through without asking Discord', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const p = { env: { DISCORD_BOT_TOKEN: 'bot-g', ADMIN_USER_IDS: '5' } };
		expect(await refuseUnlessGuildAdmin(GUILD, cookiesFor('5'), p)).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
