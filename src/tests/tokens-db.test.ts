import { describe, expect, it } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import {
	ANNOUNCE_GAP_MS,
	adjustBalance,
	awardForMessage,
	awardForVoiceMinute,
	changeBalance,
	createToken,
	deleteGuildTokens,
	deleteToken,
	findToken,
	getBalances,
	leaderboard,
	listTokens,
	mayAnnounce,
	recentLedger,
	resetToken,
	saveRules,
	tokenStats,
	updateToken,
} from '../lib/db/tokens.js';
import { LIMITS, checkRule, checkToken } from '../lib/tokens/engine.js';

const G = '900000000000000001';
const OTHER = '900000000000000002';
const ME = '111111111111111111';
const YOU = '222222222222222222';
const ADMIN = '333333333333333333';
const CH = '444444444444444444';
const VC = '555555555555555555';

const fresh = () =>
	d1(['migrations/0041_live_voice_states.sql', 'migrations/0121_server_tokens.sql'], {
		'migrations/0121_server_tokens.sql': '-- Optional commands',
	});

const settings = (over: any = {}) => {
	const r: any = checkToken({ name: 'Star', plural: 'Stars', emoji: '⭐', ...over });
	if (!r.ok) throw new Error(r.errors.join());
	return r.value;
};
const rule = (over: any = {}) => {
	const r: any = checkRule({ kind: 'message', amount: 1, every: 1, ...over });
	if (!r.ok) throw new Error(r.errors.join());
	return r.value;
};
const msg = (over: any = {}) => ({
	guild_id: G,
	actor_id: ME,
	actor_name: 'me',
	channel_id: CH,
	details: { contentLength: 30, actor_roles: [] },
	...over,
});

async function setup(db: any, tokenOver: any = {}, rules: any[] = [rule()]) {
	const made: any = await createToken(db, G, settings(tokenOver), rules, ADMIN);
	expect(made.ok).toBe(true);
	return (await listTokens(db, G)).find((t) => t.id === made.id)!;
}

describe('tokens: saving', () => {
	it('creates a token with rules and lists it back', async () => {
		const db = fresh();
		const t = await setup(db, {}, [
			rule({ amount: 2, every: 5, dailyCap: 20 }),
			rule({ kind: 'voice', every: 10 }),
		]);
		expect(t).toMatchObject({
			name: 'Star',
			plural: 'Stars',
			emoji: '⭐',
			enabled: true,
			guildId: G,
		});
		expect(t.rules).toHaveLength(2);
		expect(t.rules[0]).toMatchObject({ kind: 'message', amount: 2, every: 5, dailyCap: 20 });
		expect(t.rules[1]).toMatchObject({
			kind: 'voice',
			every: 10,
			skipAlone: true,
			skipMuted: true,
		});
	});

	it('refuses a duplicate name (any case) and a sixth token', async () => {
		const db = fresh();
		await setup(db);
		expect(await createToken(db, G, settings({ name: 'STAR' }), [], ADMIN)).toEqual({
			ok: false,
			error: 'name',
		});
		for (let i = 1; i < LIMITS.tokensPerServer; i++) {
			expect((await createToken(db, G, settings({ name: `T${i}` }), [], ADMIN)).ok).toBe(
				true
			);
		}
		expect(await createToken(db, G, settings({ name: 'One more' }), [], ADMIN)).toEqual({
			ok: false,
			error: 'limit',
		});
		// another server has its own five
		expect((await createToken(db, OTHER, settings({ name: 'Star' }), [], ADMIN)).ok).toBe(true);
	});

	it('updates settings, trims balances above a lowered cap, and keeps rule ids on save', async () => {
		const db = fresh();
		const t = await setup(db);
		await adjustBalance(db, t, ME, 'give', 500, ADMIN);
		expect(await updateToken(db, G, t.id, settings({ maxBalance: 100 }))).toBe('ok');
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(100);
		const ruleId = t.rules[0].id;
		await saveRules(db, G, t.id, [
			{ ...rule({ amount: 9 }), id: ruleId },
			rule({ kind: 'voice', every: 3 }),
		]);
		const again = (await listTokens(db, G))[0];
		expect(again.rules.map((r) => r.id)).toContain(ruleId);
		expect(again.rules.find((r) => r.id === ruleId)?.amount).toBe(9);
		expect(again.rules).toHaveLength(2);
		await saveRules(db, G, t.id, []);
		expect((await listTokens(db, G))[0].rules).toHaveLength(0);
	});

	it("never touches another server's token", async () => {
		const db = fresh();
		const t = await setup(db);
		expect(await updateToken(db, OTHER, t.id, settings({ name: 'Hacked' }))).toBe('missing');
		expect(await deleteToken(db, OTHER, t.id)).toBe(false);
		expect((await listTokens(db, G))[0].name).toBe('Star');
	});

	it('findToken matches name or plural in any case', () => {
		const list = [{ id: 1, name: 'Star', plural: 'Stars' }];
		expect(findToken(list, 'stars')?.id).toBe(1);
		expect(findToken(list, ' STAR ')?.id).toBe(1);
		expect(findToken(list, 'coin')).toBeNull();
		expect(findToken(list, '')).toBeNull();
	});
});

describe('tokens: balances', () => {
	it('gives, takes, sets, clamps at 0 and at the cap, and writes the ledger', async () => {
		const db = fresh();
		const t = await setup(db, { maxBalance: 100 });
		expect(await adjustBalance(db, t, ME, 'give', 30, ADMIN, 'welcome')).toEqual({
			before: 0,
			after: 30,
			applied: 30,
		});
		expect(await adjustBalance(db, t, ME, 'give', 500, ADMIN)).toEqual({
			before: 30,
			after: 100,
			applied: 70,
		});
		expect(await adjustBalance(db, t, ME, 'take', 1000, ADMIN)).toEqual({
			before: 100,
			after: 0,
			applied: -100,
		});
		expect((await adjustBalance(db, t, ME, 'set', 42, ADMIN)).after).toBe(42);
		const b = (await getBalances(db, G, ME)).get(t.id)!;
		expect(b.balance).toBe(42);
		expect(b.lifetime).toBe(30 + 70 + 42); // only what was gained, never reduced by takes
		const ledger = await recentLedger(db, G, t.id);
		expect(ledger.map((l) => l.delta)).toEqual([42, -100, 70, 30]); // newest first
		expect(ledger[ledger.length - 1].note).toBe('welcome');
	});

	it('the ledger adds up to the balance', async () => {
		const db = fresh();
		const t = await setup(db, { maxBalance: 200 });
		for (const [mode, n] of [
			['give', 80],
			['take', 30],
			['give', 500],
			['take', 5],
			['set', 10],
			['give', 7],
		] as const) {
			await adjustBalance(db, t, ME, mode, n, ADMIN);
		}
		const ledger = await recentLedger(db, G, t.id, 100);
		const sum = ledger.reduce((s, l) => s + l.delta, 0);
		expect(sum).toBe((await getBalances(db, G, ME)).get(t.id)!.balance);
	});

	it('leaderboard orders by balance, and stats count holders', async () => {
		const db = fresh();
		const t = await setup(db);
		await adjustBalance(db, t, ME, 'give', 5, ADMIN);
		await adjustBalance(db, t, YOU, 'give', 9, ADMIN);
		await adjustBalance(db, t, ADMIN, 'give', 1, ADMIN);
		await adjustBalance(db, t, ADMIN, 'take', 1, ADMIN); // 0 now: not on the board
		expect((await leaderboard(db, G, t.id)).map((r) => r.userId)).toEqual([YOU, ME]);
		expect(await tokenStats(db, G)).toEqual(new Map([[t.id, { holders: 2, total: 14 }]]));
	});

	it('reset zeroes everyone, keeps the history, and clears progress', async () => {
		const db = fresh();
		const t = await setup(db, {}, [rule({ every: 3 })]);
		await adjustBalance(db, t, ME, 'give', 5, ADMIN);
		await adjustBalance(db, t, YOU, 'give', 9, ADMIN);
		await awardForMessage(db, msg());
		await resetToken(db, G, t.id, ADMIN);
		expect((await leaderboard(db, G, t.id)).length).toBe(0);
		const ledger = await recentLedger(db, G, t.id, 100);
		expect(
			ledger
				.filter((l) => l.source === 'reset')
				.map((l) => l.delta)
				.sort()
		).toEqual([-5, -9].sort());
		expect((db.raw.prepare('SELECT COUNT(*) n FROM token_progress').get() as any).n).toBe(0);
	});

	it('deleting a token removes balances, rules, progress and ledger', async () => {
		const db = fresh();
		const t = await setup(db);
		await adjustBalance(db, t, ME, 'give', 5, ADMIN);
		await awardForMessage(db, msg());
		expect(await deleteToken(db, G, t.id)).toBe(true);
		for (const table of [
			'tokens',
			'token_rules',
			'token_balances',
			'token_progress',
			'token_ledger',
		]) {
			expect((db.raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as any).n).toBe(0);
		}
	});

	it('deleteGuildTokens removes only that server', async () => {
		const db = fresh();
		await setup(db);
		await createToken(db, OTHER, settings({ name: 'Coin' }), [rule()], ADMIN);
		await deleteGuildTokens(db, G);
		expect((await listTokens(db, G)).length).toBe(0);
		expect((await listTokens(db, OTHER)).length).toBe(1);
	});
});

describe('tokens: earning from messages', () => {
	it('awards every N messages, counts across calls, and ignores bots', async () => {
		const db = fresh();
		const t = await setup(db, {}, [rule({ amount: 4, every: 3 })]);
		const now = Date.UTC(2026, 0, 10, 12);
		for (let i = 0; i < 7; i++) await awardForMessage(db, msg(), now + i);
		await awardForMessage(db, msg({ actor_is_bot: true }), now);
		await awardForMessage(db, msg({ details: { isBot: true, contentLength: 30 } }), now);
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(8); // 7 messages = 2 awards
	});

	it('respects the channel list, minimum length, cooldown and daily cap', async () => {
		const db = fresh();
		const t = await setup(db, {}, [
			rule({
				amount: 1,
				every: 1,
				minLength: 10,
				channelMode: 'only',
				channelIds: [CH],
				cooldownSeconds: 30,
				dailyCap: 3,
			}),
		]);
		const now = Date.UTC(2026, 0, 10, 12);
		await awardForMessage(db, msg({ channel_id: '999999999999999999' }), now); // wrong channel
		await awardForMessage(db, msg({ details: { contentLength: 3 } }), now + 1000); // too short
		for (let i = 0; i < 10; i++) await awardForMessage(db, msg(), now + 2000 + i * 31_000); // spaced out
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(3); // capped
		await awardForMessage(db, msg(), now + 86_400_000 + 1); // next UTC day opens again
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(4);
	});

	it('a disabled token or rule earns nothing; other servers are not touched', async () => {
		const db = fresh();
		const t = await setup(db, { enabled: false });
		await awardForMessage(db, msg());
		expect((await getBalances(db, G, ME)).get(t.id)).toBeUndefined();
		await updateToken(db, G, t.id, settings({ enabled: true }));
		await awardForMessage(db, msg({ guild_id: OTHER }));
		expect((await getBalances(db, G, ME)).get(t.id)).toBeUndefined();
		await awardForMessage(db, msg());
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(1);
	});

	it('returns the awards worth announcing: milestones, and every award in that mode', async () => {
		const db = fresh();
		await setup(db, { announceMode: 'milestones', announceChannelId: CH, milestones: [3] });
		const got: number[] = [];
		for (let i = 0; i < 5; i++) {
			const a = await awardForMessage(db, msg(), Date.UTC(2026, 0, 10) + i);
			got.push(a.length);
		}
		expect(got).toEqual([0, 0, 1, 0, 0]);
	});

	it('never throws, even when the tables are missing', async () => {
		const db = d1();
		expect(await awardForMessage(db, msg())).toEqual([]);
		expect(await awardForVoiceMinute(db)).toEqual([]);
	});
});

describe('tokens: earning from voice', () => {
	const seat = (db: any, user: string, channel: string, extra: any = {}) =>
		db.raw
			.prepare(
				`INSERT INTO live_voice_states (guild_id, user_id, user_name, channel_id, self_mute, self_deaf)
				 VALUES (?, ?, ?, ?, ?, ?)`
			)
			.run(G, user, user, channel, extra.mute ? 1 : 0, extra.deaf ? 1 : 0);

	it('counts minutes for people together, skips the lone and the muted', async () => {
		const db = fresh();
		const t = await setup(db, {}, [rule({ kind: 'voice', amount: 2, every: 2 })]);
		seat(db, ME, VC);
		seat(db, YOU, VC);
		seat(db, ADMIN, '666666666666666666'); // alone in another channel
		const now = Date.UTC(2026, 0, 10, 12);
		for (let i = 0; i < 4; i++) await awardForVoiceMinute(db, now + i * 60_000);
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(4);
		expect((await getBalances(db, G, YOU)).get(t.id)?.balance).toBe(4);
		expect((await getBalances(db, G, ADMIN)).get(t.id)).toBeUndefined();
	});

	it('a muted person does not earn; muting can be allowed by the rule', async () => {
		const db = fresh();
		const t = await setup(db, {}, [
			rule({ kind: 'voice', amount: 1, every: 1, skipMuted: false }),
		]);
		seat(db, ME, VC, { mute: true });
		seat(db, YOU, VC);
		await awardForVoiceMinute(db, Date.UTC(2026, 0, 10));
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(1);
		await saveRules(db, G, t.id, [
			{ ...rule({ kind: 'voice', amount: 1, every: 1 }), id: t.rules[0].id },
		]);
		await awardForVoiceMinute(db, Date.UTC(2026, 0, 10) + 60_000);
		expect((await getBalances(db, G, ME)).get(t.id)?.balance).toBe(1); // muted now: no more
		expect((await getBalances(db, G, YOU)).get(t.id)?.balance).toBe(2);
	});
});

describe('tokens: announcement throttle', () => {
	it('lets an every-award message through once per gap, milestones always', async () => {
		const db = fresh();
		const t = await setup(db);
		await changeBalance(db, {
			tokenId: t.id,
			guildId: G,
			userId: ME,
			delta: 1,
			max: null,
			source: 'rule',
		});
		const award: any = { token: t, userId: ME };
		const now = 1_000_000_000_000;
		expect(await mayAnnounce(db, award, now)).toBe(true);
		expect(await mayAnnounce(db, award, now + 1000)).toBe(false);
		expect(await mayAnnounce(db, award, now + ANNOUNCE_GAP_MS + 1)).toBe(true);
		expect(await mayAnnounce(db, { ...award, milestone: 100 }, now + ANNOUNCE_GAP_MS + 2)).toBe(
			true
		);
	});
});
