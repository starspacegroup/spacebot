import { afterEach, describe, expect, it, vi } from 'vitest';
import { postNotices, removeNotices, NOTICE_TEXT } from '../lib/server/voice-chat-notice.js';

const GUILD = '100000000000000001';
const CHAN = '200000000000000002';
const MSG = '300000000000000003';

function fakeDb(rows: Array<{ channel_id: string; notice_id: string | null }>) {
	const log: string[] = [];
	return {
		log,
		prepare(sql: string) {
			return {
				bind: (...args: unknown[]) => ({
					all: async () => ({
						results: sql.includes('notice_id IS NULL')
							? rows
									.filter((r) => !r.notice_id)
									.map((r) => ({ guild_id: GUILD, ...r }))
							: rows.filter((r) => r.notice_id),
					}),
					run: async () => {
						log.push(`${sql.split(' SET ')[1]?.split(' WHERE')[0]} ${args.join(',')}`);
					},
				}),
			};
		},
	};
}

afterEach(() => vi.unstubAllGlobals());

describe('voice chat notice', () => {
	it('posts the notice, pins it and remembers it', async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: any) => {
				calls.push(
					`${init.method} ${String(url).replace('https://discord.com/api/v10', '')}`
				);
				return new Response(JSON.stringify({ id: MSG }), { status: 200 });
			})
		);
		const db = fakeDb([{ channel_id: CHAN, notice_id: null }]);
		const out = await postNotices(db, 'tok');
		expect(out.posted).toBe(1);
		expect(calls).toEqual([
			`POST /channels/${CHAN}/messages`,
			`PUT /channels/${CHAN}/pins/${MSG}`,
		]);
		expect(db.log.some((l) => l.includes(`notice_id = ? ${MSG}`))).toBe(true);
		expect(NOTICE_TEXT).toContain('Pinned messages stay');
	});

	it('counts the try and does not remember a notice Discord refused', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('{}', { status: 403 }))
		);
		const db = fakeDb([{ channel_id: CHAN, notice_id: null }]);
		expect((await postNotices(db, 'tok')).posted).toBe(0);
		expect(db.log.some((l) => l.includes('notice_tries'))).toBe(true);
		expect(db.log.some((l) => l.includes('notice_id = ?'))).toBe(false);
	});

	it('takes the notice down from a channel being switched off', async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init: any) => {
				calls.push(
					`${init.method} ${String(url).replace('https://discord.com/api/v10', '')}`
				);
				return new Response(null, { status: 204 });
			})
		);
		const db = fakeDb([{ channel_id: CHAN, notice_id: MSG }]);
		await removeNotices(db, 'tok', GUILD, []);
		expect(calls).toEqual([`DELETE /channels/${CHAN}/messages/${MSG}`]);
	});
});
