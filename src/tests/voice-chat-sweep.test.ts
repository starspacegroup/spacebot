import { afterEach, describe, expect, it, vi } from 'vitest';
import { sweepVoiceChat } from '../lib/server/clearchat-command.js';

const GUILD = '100000000000000001';
const CHAN = '200000000000000002';

/** A fake D1: one pending channel, tracks the stamp and tries. */
function fakeDb(present: string[] = []) {
	const state = { swept: false, tries: 0, cursor: '' };
	const db = {
		state,
		prepare(sql: string) {
			return {
				bind: (...args: unknown[]) => ({
					all: async () => ({
						results: sql.includes('FROM live_voice_states')
							? present.map((user_id) => ({ user_id }))
							: sql.includes('notice_id IS NULL')
								? []
								: state.swept
									? []
									: [
											{
												guild_id: GUILD,
												channel_id: CHAN,
												sweep_cursor: state.cursor || null,
											},
										],
					}),
					first: async () => ({ sweep_tries: ++state.tries }),
					run: async () => {
						if (sql.includes('sweep_cursor')) state.cursor = String(args[0]);
						else state.swept = true;
					},
				}),
			};
		},
	};
	return db;
}

/** A fake Discord: messages by author, voice states by user, with call counting. */
function fakeDiscord(opts: {
	messages: Array<{
		author: string;
		bot?: boolean;
		ageDays?: number;
		pinned?: boolean;
		interactionUser?: string;
	}>;
	voice?: Record<string, number | string>;
	bulkStatus?: number;
	/** The first bulk delete is rate limited with a short retry-after; the retry works. */
	bulkRetryOnce?: boolean;
}) {
	const calls: string[] = [];
	const deleted: string[] = [];
	const now = Date.now();
	const epoch = 1420070400000;
	const rows: Array<Record<string, any>> = opts.messages.map((m, i) => {
		const ts = now - (m.ageDays ?? 0) * 86_400_000 - i * 1000;
		const id = String((BigInt(ts - epoch) << 22n) + BigInt(i));
		return {
			id,
			author: { id: m.author, bot: Boolean(m.bot) },
			pinned: Boolean(m.pinned),
			...(m.interactionUser
				? { interaction_metadata: { user: { id: m.interactionUser } } }
				: {}),
		};
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: any = {}) => {
			const path = String(url).replace('https://discord.com/api/v10', '');
			calls.push(`${init.method ?? 'GET'} ${path}`);
			const json = (body: unknown, status = 200) =>
				new Response(JSON.stringify(body), { status });
			// The sweep first checks the row really is a voice channel of this server.
			if (path === `/channels/${CHAN}`) return json({ id: CHAN, guild_id: GUILD, type: 2 });
			if (path.startsWith(`/channels/${CHAN}/messages?`)) {
				const before = new URL(`http://x${path}`).searchParams.get('before');
				const start = before ? rows.findIndex((r) => r.id === before) + 1 : 0;
				return json(rows.slice(start, start + 100));
			}
			if (path.includes('/voice-states/')) {
				const user = path.split('/').pop()!;
				const v = opts.voice?.[user];
				if (v === undefined) return json({ message: 'Unknown Voice State' }, 404);
				if (typeof v === 'number') return json({}, v);
				return json({ channel_id: v });
			}
			if (path.endsWith('/bulk-delete')) {
				if (opts.bulkRetryOnce && !calls.some((c) => c === 'RETRIED')) {
					calls.push('RETRIED');
					return json({ retry_after: 0.01 }, 429);
				}
				if (opts.bulkStatus && opts.bulkStatus !== 204) return json({}, opts.bulkStatus);
				const gone: string[] = JSON.parse(init.body).messages;
				deleted.push(...gone);
				for (const g of gone)
					rows.splice(
						rows.findIndex((r) => r.id === g),
						1
					);
				return new Response(null, { status: 204 });
			}
			if (init.method === 'DELETE') {
				const g = path.split('/').pop()!;
				deleted.push(g);
				rows.splice(
					rows.findIndex((r) => r.id === g),
					1
				);
				return new Response(null, { status: 204 });
			}
			return json({}, 404);
		})
	);
	const all = rows.map((r) => r.id);
	return { calls, deleted, rows, all };
}

afterEach(() => vi.unstubAllGlobals());

describe('sweepVoiceChat', () => {
	it('deletes people who are gone and bot messages, spares those Discord says are in the channel and pins', async () => {
		const d = fakeDiscord({
			messages: [
				{ author: 'gone1' },
				{ author: 'gone2' },
				{ author: 'inchan' },
				{ author: 'flaky' },
				{ author: 'botty', bot: true },
				{ author: 'gone1', pinned: true },
			],
			voice: { inchan: CHAN, flaky: 500 },
		});
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		const ids = d.all;
		// Bot messages go in the first sweep too (ids[4]); pins and the person in the call stay.
		expect(new Set(d.deleted)).toEqual(new Set([ids[0], ids[1], ids[4]]));
		// It made progress, so the next run checks again; that one finds nothing and finishes.
		expect(db.state.swept).toBe(false);
		await sweepVoiceChat(db, 'tok');
		expect(db.state.swept).toBe(true);
	});

	it('spares someone the snapshot lacks but Discord says is in the channel', async () => {
		const d = fakeDiscord({
			messages: [{ author: 'late' }, { author: 'gone' }],
			voice: { late: CHAN },
		});
		await sweepVoiceChat(fakeDb([]), 'tok');
		expect(d.deleted).toEqual([d.all[1]]);
	});

	it('stays inside the subrequest budget even for a huge, busy chat', async () => {
		const messages = Array.from({ length: 300 }, (_, i) => ({
			author: `u${i % 80}`,
			ageDays: i % 3 === 0 ? 30 : 1,
		}));
		const d = fakeDiscord({ messages });
		await sweepVoiceChat(fakeDb(), 'tok');
		expect(d.calls.length).toBeLessThanOrEqual(45);
	});

	it('leaves the channel for the next run when Discord rate limits, and gives up after the retry cap', async () => {
		fakeDiscord({ messages: [{ author: 'a' }, { author: 'b' }], bulkStatus: 429 });
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		expect(db.state.swept).toBe(false);
		for (let i = 0; i < 1000; i++) await sweepVoiceChat(db, 'tok');
		expect(db.state.swept).toBe(true);
	});

	it('stamps a channel it cannot read, so it is not retried every minute', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('{}', { status: 403 }))
		);
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		expect(db.state.swept).toBe(true);
	});

	it('deletes every bot message, whoever it answered, and still spares a person in the call', async () => {
		const d = fakeDiscord({
			messages: [
				{ author: 'spacebot', bot: true, interactionUser: 'gone' },
				{ author: 'spacebot', bot: true, interactionUser: 'here' },
				{ author: 'musicbot', bot: true },
				{ author: 'here' },
				{ author: 'gone' },
			],
			voice: { here: CHAN },
		});
		await sweepVoiceChat(fakeDb(), 'tok');
		expect(new Set(d.deleted)).toEqual(new Set([d.all[0], d.all[1], d.all[2], d.all[4]]));
	});

	it('waits out a short Discord slow-down and carries on in the same pass', async () => {
		const d = fakeDiscord({
			messages: [{ author: 'a' }, { author: 'b' }],
			bulkRetryOnce: true,
		});
		await sweepVoiceChat(fakeDb(), 'tok');
		expect(d.deleted).toHaveLength(2);
	});

	it('walks back past a full window of what stays, and deletes the old messages behind it', async () => {
		// 320 newest messages are from someone in the call; the 20 oldest are from people who left.
		const messages = [
			...Array.from({ length: 320 }, () => ({ author: 'here' })),
			...Array.from({ length: 20 }, () => ({ author: 'gone' })),
		];
		const d = fakeDiscord({ messages, voice: { here: CHAN } });
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		// The newest window holds nothing to delete, so the cursor moves on instead of stamping.
		expect(db.state.swept).toBe(false);
		expect(db.state.cursor).not.toBe('');
		expect(d.deleted).toHaveLength(0);
		for (let i = 0; i < 6 && !db.state.swept; i++) await sweepVoiceChat(db, 'tok');
		expect(d.deleted).toHaveLength(20);
		expect(db.state.swept).toBe(true);
	});

	it('leaves the channel for the next run when Discord is busy on the first read', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				const path = String(url).replace('https://discord.com/api/v10', '');
				if (path === `/channels/${CHAN}`) {
					return new Response(JSON.stringify({ guild_id: GUILD, type: 2 }), {
						status: 200,
					});
				}
				return new Response('{"retry_after":99}', { status: 429 });
			})
		);
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		expect(db.state.swept).toBe(false);
	});

	it('never sweeps a channel that belongs to another server', async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: any = {}) => {
				const path = String(url).replace('https://discord.com/api/v10', '');
				calls.push(`${init.method ?? 'GET'} ${path}`);
				if (path === `/channels/${CHAN}`) {
					return new Response(
						JSON.stringify({ guild_id: '999999999999999999', type: 2 }),
						{ status: 200 }
					);
				}
				return new Response('[]', { status: 200 });
			})
		);
		const db = fakeDb();
		await sweepVoiceChat(db, 'tok');
		expect(calls.some((c) => c.includes('/messages'))).toBe(false);
		expect(db.state.swept).toBe(true);
	});
});
