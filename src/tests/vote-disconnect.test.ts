import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const enabled = vi.hoisted(() => ({ on: true }));
vi.mock('../lib/db/commands.js', () => ({
	getCommandByName: async () => (enabled.on ? { name: 'votedisconnect' } : null),
}));

beforeEach(() => {
	enabled.on = true;
});

import {
	MIN_ELECTORATE,
	handleVoteDisconnectCommand,
	handleVoteDisconnectComponent,
	sweepVoteDisconnects,
	verdict,
	votesNeeded,
} from '../lib/server/vote-disconnect.js';

describe('the voting rule', () => {
	it('needs a strict majority, and never fewer than two', () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 500 }), (eligible) => {
				const need = votesNeeded(eligible);
				expect(need).toBeGreaterThanOrEqual(2);
				if (eligible >= 2) expect(need * 2).toBeGreaterThan(eligible);
			})
		);
		expect([2, 3, 4, 5, 10].map(votesNeeded)).toEqual([2, 2, 3, 3, 6]);
	});

	it('passes exactly when yes reaches the bar', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 60 }),
				fc.integer({ min: 0, max: 60 }),
				fc.integer({ min: 0, max: 60 }),
				(eligible, a, b) => {
					const yes = Math.min(a, eligible);
					const no = Math.min(b, eligible - yes);
					const v = verdict(eligible, yes, no);
					expect(v === 'pass').toBe(yes >= votesNeeded(eligible));
				}
			)
		);
	});

	it('only fails once the bar is out of reach, and more yes never turns a pass into a fail', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 40 }),
				fc.integer({ min: 0, max: 40 }),
				fc.integer({ min: 0, max: 40 }),
				(eligible, a, b) => {
					const yes = Math.min(a, eligible);
					const no = Math.min(b, eligible - yes);
					const need = votesNeeded(eligible);
					const v = verdict(eligible, yes, no);
					if (v === 'fail') expect(yes + (eligible - yes - no)).toBeLessThan(need);
					if (v === 'open')
						expect(yes + (eligible - yes - no)).toBeGreaterThanOrEqual(need);
					if (yes < eligible && no > 0 && v === 'pass') {
						expect(verdict(eligible, yes + 1, no - 1)).toBe('pass');
					}
				}
			)
		);
	});
});

const SCHEMA = `
CREATE TABLE live_voice_states (guild_id TEXT, user_id TEXT, channel_id TEXT, PRIMARY KEY (guild_id, user_id));
CREATE TABLE guild_members_cache (guild_id TEXT, user_id TEXT, is_bot INTEGER DEFAULT 0, PRIMARY KEY (guild_id, user_id));
CREATE TABLE guild_metadata (guild_id TEXT PRIMARY KEY, owner_id TEXT);
CREATE TABLE guild_settings (guild_id TEXT PRIMARY KEY, excluded_categories TEXT);
CREATE TABLE event_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, event_type TEXT, event_category TEXT,
	actor_id TEXT, actor_name TEXT, actor_is_bot INTEGER, actor_avatar TEXT, actor_discriminator TEXT,
	target_id TEXT, target_name TEXT, target_avatar TEXT, channel_id TEXT, channel_name TEXT,
	details TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;
const TABLES = readFileSync('migrations/0128_vote_disconnect.sql', 'utf8').slice(
	readFileSync('migrations/0128_vote_disconnect.sql', 'utf8').indexOf(
		'CREATE TABLE IF NOT EXISTS vote_disconnects'
	)
);

const G = '100000000000000001';
const VC = '200000000000000001';
const user = (n: number) => `30000000000000000${n}`;

function world(inChannel: number[], opts: { other?: number[] } = {}) {
	const db = createSqliteD1(SCHEMA + TABLES);
	for (const n of inChannel)
		db.exec(`INSERT INTO live_voice_states VALUES ('${G}', '${user(n)}', '${VC}')`);
	for (const n of opts.other ?? [])
		db.exec(`INSERT INTO live_voice_states VALUES ('${G}', '${user(n)}', '999')`);
	return db;
}

const cmd = (starter: number, target: number, extra: any = {}) => ({
	guild_id: G,
	member: { user: { id: user(starter) } },
	data: { name: 'votedisconnect', options: [{ name: 'user', value: user(target) }], ...extra },
});
const press = (voter: number, kind: 'yes' | 'no', id = 1) => ({
	guild_id: G,
	member: { user: { id: user(voter) } },
	data: { custom_id: `votedc:${kind}:${id}` },
});
const text = (r: any) => String(r.data?.content ?? '');

function fakeDiscord(inVoice = true) {
	const calls: any[] = [];
	return {
		calls,
		members: {
			voiceState: async () =>
				inVoice ? { channel_id: VC } : Promise.reject(new Error('404')),
			setVoiceChannel: async (...a: any[]) => void calls.push(a),
		},
	};
}

describe('/votedisconnect', () => {
	beforeEach(() => {
		enabled.on = true;
	});

	it('starts a vote with the starter counted as a yes', async () => {
		const db = world([1, 2, 3, 4]);
		const r: any = await handleVoteDisconnectCommand(cmd(1, 4), db);
		expect(r.type).toBe(4);
		expect(text(r)).toContain('**1** of 2 needed');
		expect(r.data.components[0].components.map((c: any) => c.custom_id)).toEqual([
			'votedc:yes:1',
			'votedc:no:1',
		]);
	});

	it('refuses when off, or when the rules are not met', async () => {
		enabled.on = false;
		expect(text(await handleVoteDisconnectCommand(cmd(1, 4), world([1, 2, 3, 4])))).toContain(
			'not turned on'
		);
		enabled.on = true;
		expect(text(await handleVoteDisconnectCommand(cmd(1, 1), world([1, 2, 3])))).toContain(
			'leave the channel'
		);
		expect(text(await handleVoteDisconnectCommand(cmd(1, 2), world([2, 3, 4])))).toContain(
			'Join a voice channel'
		);
		expect(
			text(await handleVoteDisconnectCommand(cmd(1, 2), world([1, 3], { other: [2] })))
		).toContain('isn’t in your voice channel');
		expect(MIN_ELECTORATE).toBe(2);
		expect(text(await handleVoteDisconnectCommand(cmd(1, 2), world([1, 2])))).toContain(
			'at least 2'
		);
		const owned = world([1, 2, 3, 4]);
		owned.exec(`INSERT INTO guild_metadata VALUES ('${G}', '${user(4)}')`);
		expect(text(await handleVoteDisconnectCommand(cmd(1, 4), owned))).toContain('owner');
		const admin = cmd(1, 4, {
			resolved: { members: { [user(4)]: { permissions: '8' } } },
		});
		expect(text(await handleVoteDisconnectCommand(admin, world([1, 2, 3, 4])))).toContain(
			'Administrators'
		);
		const bot = cmd(1, 4, { resolved: { users: { [user(4)]: { bot: true } } } });
		expect(text(await handleVoteDisconnectCommand(bot, world([1, 2, 3, 4])))).toContain('Bots');
	});

	it('does not count bots, or the target, in the electorate', async () => {
		const db = world([1, 2, 3, 4]);
		db.exec(`INSERT INTO guild_members_cache VALUES ('${G}', '${user(3)}', 1)`);
		// electorate is 1 and 2 only: two people, so a vote can start and needs both
		const r: any = await handleVoteDisconnectCommand(cmd(1, 4), db);
		expect(text(r)).toContain('of 2 needed');
	});

	it('allows one open vote per channel, and cools down starter and target', async () => {
		const db = world([1, 2, 3, 4, 5]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		expect(text(await handleVoteDisconnectCommand(cmd(2, 5), db))).toContain(
			'already a vote open'
		);
		db.exec(`UPDATE vote_disconnects SET status = 'failed'`);
		expect(text(await handleVoteDisconnectCommand(cmd(1, 5), db))).toContain('a few minutes');
		expect(text(await handleVoteDisconnectCommand(cmd(2, 4), db))).toContain('recently');
	});
});

describe('the buttons', () => {
	it('passes at the bar and disconnects once, even if pressed again', async () => {
		const db = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		const discord = fakeDiscord();
		const r: any = await handleVoteDisconnectComponent(press(2, 'yes'), db, discord);
		expect(r.type).toBe(7);
		expect(text(r)).toContain('passed with **2** votes');
		expect(discord.calls).toHaveLength(1);
		expect(discord.calls[0].slice(0, 3)).toEqual([G, user(4), null]);
		const again: any = await handleVoteDisconnectComponent(press(3, 'yes'), db, discord);
		expect(text(again)).toContain('already closed');
		expect(discord.calls).toHaveLength(1);
	});

	it('fails once the bar is out of reach, and keeps the person', async () => {
		const db = world([1, 2, 3, 4, 5, 6]);
		await handleVoteDisconnectCommand(cmd(1, 6), db);
		const discord = fakeDiscord();
		await handleVoteDisconnectComponent(press(2, 'no'), db, discord);
		await handleVoteDisconnectComponent(press(3, 'no'), db, discord);
		const r: any = await handleVoteDisconnectComponent(press(4, 'no'), db, discord);
		expect(text(r)).toContain('It stays');
		expect(discord.calls).toHaveLength(0);
	});

	it('lets a voter change their mind, and ignores people outside the channel or the target', async () => {
		const db = world([1, 2, 3, 4, 5], { other: [6] });
		await handleVoteDisconnectCommand(cmd(1, 5), db);
		const discord = fakeDiscord();
		expect(text(await handleVoteDisconnectComponent(press(6, 'yes'), db, discord))).toContain(
			'Only people in that voice channel'
		);
		expect(text(await handleVoteDisconnectComponent(press(5, 'no'), db, discord))).toContain(
			'your own'
		);
		await handleVoteDisconnectComponent(press(2, 'no'), db, discord);
		await handleVoteDisconnectComponent(press(2, 'yes'), db, discord);
		const r: any = await handleVoteDisconnectComponent(press(3, 'yes'), db, discord);
		expect(text(r)).toContain('passed');
	});

	it('does not count a yes from someone who has since left', async () => {
		const db = world([1, 2, 3, 4, 5]);
		await handleVoteDisconnectCommand(cmd(1, 5), db);
		// starter leaves the channel: their yes no longer counts, so one more yes is not enough
		db.exec(`UPDATE live_voice_states SET channel_id = '999' WHERE user_id = '${user(1)}'`);
		const r: any = await handleVoteDisconnectComponent(press(2, 'yes'), db, fakeDiscord());
		expect(text(r)).toContain('**1** of');
	});

	it('closes an expired vote on the next press', async () => {
		const db = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		db.exec(`UPDATE vote_disconnects SET expires_at = datetime('now', '-1 seconds')`);
		const r: any = await handleVoteDisconnectComponent(press(2, 'yes'), db, fakeDiscord());
		expect(text(r)).toContain('ran out of time');
	});

	it('says so when Discord refuses, or the person already left', async () => {
		const refuse = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), refuse);
		const bad = fakeDiscord();
		bad.members.setVoiceChannel = async () => {
			throw new Error('Missing Permissions');
		};
		expect(text(await handleVoteDisconnectComponent(press(2, 'yes'), refuse, bad))).toContain(
			'Move Members'
		);
		const gone = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), gone);
		expect(
			text(await handleVoteDisconnectComponent(press(2, 'yes'), gone, fakeDiscord(false)))
		).toContain('already left');
	});
});

describe('footguns', () => {
	it('stops a vote in flight when the command is switched off', async () => {
		const db = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		enabled.on = false;
		const discord = fakeDiscord();
		const r: any = await handleVoteDisconnectComponent(press(2, 'yes'), db, discord);
		expect(text(r)).toContain('turned off');
		expect(discord.calls).toHaveLength(0);
	});
});

describe('accessories', () => {
	it('writes one Logs entry when a vote passes', async () => {
		const db = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		await handleVoteDisconnectComponent(press(2, 'yes'), db, fakeDiscord());
		const rows = (await db.prepare('SELECT * FROM event_logs').all()).results as any[];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			event_type: 'MEMBER_VOTE_DISCONNECT',
			event_category: 'moderation',
			actor_id: user(1),
			target_id: user(4),
			channel_id: VC,
		});
		expect(JSON.parse(rows[0].details)).toMatchObject({ result: 'disconnected', yes: 2 });
	});

	it('remembers the card from the first button press', async () => {
		const db = world([1, 2, 3, 4, 5]);
		await handleVoteDisconnectCommand(cmd(1, 5), db);
		const withMessage = { ...press(2, 'no'), message: { id: '555' } };
		await handleVoteDisconnectComponent(withMessage, db, fakeDiscord());
		const row: any = await db.prepare('SELECT message_id FROM vote_disconnects').first();
		expect(row.message_id).toBe('555');
	});

	it('the sweep closes expired votes and edits their cards, once', async () => {
		const db = world([1, 2, 3, 4]);
		await handleVoteDisconnectCommand(cmd(1, 4), db);
		db.exec(`UPDATE vote_disconnects SET message_id = '777'`);
		const edits: any[] = [];
		const discord = { channels: { editMessage: async (...a: any[]) => void edits.push(a) } };
		expect(await sweepVoteDisconnects(db, discord)).toEqual({ closed: 0, failed: 0 });
		db.exec(`UPDATE vote_disconnects SET expires_at = datetime('now', '-5 seconds')`);
		expect(await sweepVoteDisconnects(db, discord)).toEqual({ closed: 1, failed: 0 });
		expect(edits).toHaveLength(1);
		expect(edits[0][0]).toBe(VC);
		expect(edits[0][1]).toBe('777');
		expect(edits[0][2].content).toContain('ran out of time');
		expect(edits[0][2].components[0].components.every((c: any) => c.disabled)).toBe(true);
		expect(await sweepVoteDisconnects(db, discord)).toEqual({ closed: 0, failed: 0 });
		expect(edits).toHaveLength(1);
	});
});
