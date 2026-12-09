import { beforeEach, describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';

const h = vi.hoisted(() => ({ cmd: null as any }));
vi.mock('../lib/db/commands.js', () => ({ getCommandByName: async () => h.cmd }));
const sent: any[] = [];
vi.mock('../lib/server/token-announce.js', () => ({
	sendAnnouncements: async (_db: any, _t: string, awards: any[]) => void sent.push(...awards),
}));

import { handleTokenCommand, isTokenCommand } from '../lib/server/token-commands.js';
import { adjustBalance, createToken, getBalances, listTokens } from '../lib/db/tokens.js';
import { checkRule, checkToken } from '../lib/tokens/engine.js';

const G = '900000000000000001';
const ME = '111111111111111111';
const YOU = '222222222222222222';
const BOT = '777777777777777777';
const ADMIN = '333333333333333333';

const fresh = () =>
	d1(['migrations/0041_live_voice_states.sql', 'migrations/0121_server_tokens.sql'], {
		'migrations/0121_server_tokens.sql': '-- Optional commands',
	});

async function withToken(db: any, over: any = {}) {
	const s: any = checkToken({ name: 'Star', plural: 'Stars', emoji: '⭐', ...over });
	const r: any = checkRule({ kind: 'message', amount: 1, every: 1 });
	const made: any = await createToken(db, G, s.value, [r.value], ADMIN);
	return (await listTokens(db, G)).find((t) => t.id === made.id)!;
}

const run = (db: any, name: string, options: any[] = [], extra: any = {}) =>
	handleTokenCommand(
		{
			guild_id: G,
			member: { user: { id: ME } },
			data: { name, type: 1, options, ...extra },
		},
		{ botToken: 'tok', db },
		(work) => void work
	) as Promise<any>;

beforeEach(() => {
	h.cmd = { guild_id: '__built_in__', is_built_in: 1 };
	sent.length = 0;
});

describe('token commands', () => {
	it('knows its names', () => {
		expect(['balance', 'leaderboard', 'give'].every(isTokenCommand)).toBe(true);
		expect(isTokenCommand('ping')).toBe(false);
	});

	it("steps aside for a server's own command of the same name", async () => {
		h.cmd = { guild_id: G, is_built_in: 0, name: 'balance' };
		expect(await run(fresh(), 'balance')).toBeNull();
	});

	it('says so when the command is off, or there are no tokens', async () => {
		h.cmd = null;
		expect((await run(fresh(), 'balance')).data.content).toMatch(/not turned on/);
		h.cmd = { guild_id: '__built_in__', is_built_in: 1 };
		expect((await run(fresh(), 'balance')).data.content).toMatch(/no tokens yet/);
	});

	it('balance shows what you hold, privately, with lifetime when it differs', async () => {
		const db = fresh();
		const t = await withToken(db);
		await adjustBalance(db, t, ME, 'give', 50, ADMIN);
		await adjustBalance(db, t, ME, 'take', 20, ADMIN);
		const r = await run(db, 'balance');
		expect(r.data.flags).toBe(64);
		expect(r.data.content).toBe('⭐ Star: **30** (50 earned in total)');
	});

	it('balance with an unknown token lists the real ones', async () => {
		const db = fresh();
		await withToken(db);
		expect((await run(db, 'balance', [{ name: 'token', value: 'coin' }])).data.content).toMatch(
			/This server has: Star/
		);
		expect(
			(await run(db, 'balance', [{ name: 'token', value: 'STARS' }])).data.content
		).toMatch(/Star:/);
	});

	it('leaderboard is public, ordered, and mentions without pinging', async () => {
		const db = fresh();
		const t = await withToken(db);
		await adjustBalance(db, t, ME, 'give', 5, ADMIN);
		await adjustBalance(db, t, YOU, 'give', 9, ADMIN);
		const r = await run(db, 'leaderboard');
		expect(r.data.flags).toBeUndefined();
		expect(r.data.allowed_mentions).toEqual({ parse: [] });
		expect(r.data.content).toBe(
			`**⭐ Star leaderboard**\n1. <@${YOU}> — **9**\n2. <@${ME}> — **5**`
		);
	});

	const give = (db: any, amount: number, user = YOU, extra: any = {}) =>
		run(
			db,
			'give',
			[
				{ name: 'user', value: user },
				{ name: 'amount', value: amount },
				{ name: 'reason', value: 'contest' },
			],
			{
				resolved: { users: { [user]: { username: 'you' } }, members: { [user]: {} } },
				...extra,
			}
		);

	it('give adds, announces, and records who did it and why', async () => {
		const db = fresh();
		const t = await withToken(db);
		const r = await give(db, 25);
		expect(r.data.content).toBe(`Gave 25 Stars to <@${YOU}>. They now have **25**.`);
		expect((await getBalances(db, G, YOU)).get(t.id)?.balance).toBe(25);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			userId: YOU,
			amount: 25,
			before: 0,
			after: 25,
			reason: 'manual',
		});
		const row: any = db.raw.prepare('SELECT actor_id, note, source FROM token_ledger').get();
		expect(row).toMatchObject({ actor_id: ME, note: 'contest', source: 'manual' });
	});

	it('a negative amount takes, and never below 0', async () => {
		const db = fresh();
		const t = await withToken(db);
		await adjustBalance(db, t, YOU, 'give', 10, ADMIN);
		expect((await give(db, -4)).data.content).toMatch(/Took 4 Stars from/);
		expect((await give(db, -100)).data.content).toMatch(/Took 6 Stars from/);
		expect((await give(db, -1)).data.content).toMatch(/Nothing changed/);
		expect((await getBalances(db, G, YOU)).get(t.id)?.balance).toBe(0);
	});

	it('respects the token cap', async () => {
		const db = fresh();
		await withToken(db, { maxBalance: 10 });
		expect((await give(db, 500)).data.content).toMatch(/Gave 10 Stars/);
		expect((await give(db, 5)).data.content).toMatch(/Nothing changed/);
	});

	it('refuses 0, fractions, bots, and people who are not in the server', async () => {
		const db = fresh();
		await withToken(db);
		expect((await give(db, 0)).data.content).toMatch(/whole number/);
		expect((await give(db, 1.5)).data.content).toMatch(/whole number/);
		expect(
			(
				await give(db, 5, BOT, {
					resolved: { users: { [BOT]: { bot: true } }, members: { [BOT]: {} } },
				})
			).data.content
		).toMatch(/Bots/);
		expect(
			(await give(db, 5, YOU, { resolved: { users: {}, members: {} } })).data.content
		).toMatch(/not in this server/);
		expect(sent).toHaveLength(0);
	});
});
