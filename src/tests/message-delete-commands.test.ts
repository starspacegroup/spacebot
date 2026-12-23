import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	handleMessageDeleteCommand,
	parseMessageRef,
} from '../lib/server/message-delete-commands.js';

const GUILD = '100000000000000001';
const CHAN = '200000000000000002';
const MSG = '300000000000000003';
const id = fc.stringMatching(/^[1-9]\d{16,18}$/);

describe('parseMessageRef', () => {
	it('reads a bare id in this channel, and a link in this server', () => {
		fc.assert(
			fc.property(id, id, id, (c, m, other) => {
				expect(parseMessageRef(m, GUILD, c)).toEqual({ channelId: c, messageId: m });
				const link = `https://discord.com/channels/${GUILD}/${other}/${m}`;
				expect(parseMessageRef(link, GUILD, c)).toEqual({ channelId: other, messageId: m });
				expect(parseMessageRef(`<${link}>`, GUILD, c)?.messageId).toBe(m);
			})
		);
	});

	it('refuses a link to another server and anything that is not an id or a link', () => {
		fc.assert(
			fc.property(id, id, id, (g, c, m) => {
				fc.pre(g !== GUILD);
				expect(
					parseMessageRef(`https://discord.com/channels/${g}/${c}/${m}`, GUILD, c)
				).toBeNull();
			})
		);
		for (const bad of [
			'',
			'hello',
			'123',
			'@everyone',
			'../../x',
			`${MSG}/../${MSG}`,
			null,
			7,
		]) {
			expect(parseMessageRef(bad, GUILD, CHAN)).toBeNull();
		}
	});
});

function fakeDb(on: boolean) {
	return {
		prepare: () => ({
			bind: () => ({ first: async () => (on ? { name: 'x', enabled: 1 } : null) }),
		}),
	};
}

const menu = (name: string, extra: Record<string, unknown> = {}) => ({
	guild_id: GUILD,
	channel_id: CHAN,
	application_id: '400000000000000004',
	token: 't',
	data: { name, type: 3, target_id: MSG, ...extra },
});

afterEach(() => vi.unstubAllGlobals());

describe('handleMessageDeleteCommand', () => {
	it('deletes the message that was right-clicked', async () => {
		const fetchMock = vi.fn(async (..._a: unknown[]) => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const res: any = await handleMessageDeleteCommand(
			menu('delete-message'),
			{ botToken: 'tok', db: fakeDb(true) },
			() => {}
		);
		expect(res.data.content).toBe('Deleted.');
		expect(res.data.flags).toBe(64);
		expect(fetchMock.mock.calls[0][0]).toBe(
			`https://discord.com/api/v10/channels/${CHAN}/messages/${MSG}`
		);
	});

	it('refuses a message in another channel, or another server, in the slash form', async () => {
		const fetchMock = vi.fn(async (..._a: unknown[]) => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const OTHER = '600000000000000006';
		for (const message of [
			`https://discord.com/channels/${GUILD}/${OTHER}/${MSG}`,
			`https://discord.com/channels/700000000000000007/${CHAN}/${MSG}`,
		]) {
			const res: any = await handleMessageDeleteCommand(
				{
					...menu('delete-message'),
					data: {
						name: 'delete-message',
						type: 1,
						options: [{ name: 'message', value: message }],
					},
				},
				{ botToken: 'tok', db: fakeDb(true) },
				() => {}
			);
			expect(res.data.content).toMatch(/another channel|link from this server/);
		}
		expect(fetchMock).not.toHaveBeenCalled();
		// A link to a message in the channel the command was run in still works.
		const ok: any = await handleMessageDeleteCommand(
			{
				...menu('delete-message'),
				data: {
					name: 'delete-message',
					type: 1,
					options: [
						{
							name: 'message',
							value: `https://discord.com/channels/${GUILD}/${CHAN}/${MSG}`,
						},
					],
				},
			},
			{ botToken: 'tok', db: fakeDb(true) },
			() => {}
		);
		expect(ok.data.content).toBe('Deleted.');
	});

	it('does nothing when the server has not turned the command on', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const res: any = await handleMessageDeleteCommand(
			menu('delete-message'),
			{ botToken: 'tok', db: fakeDb(false) },
			() => {}
		);
		expect(res.data.content).toContain('not turned on');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('says plainly when the message is gone or the bot lacks permission', async () => {
		for (const [status, text] of [
			[404, 'already gone'],
			[403, 'Manage Messages'],
		] as const) {
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response('{}', { status }))
			);
			const res: any = await handleMessageDeleteCommand(
				menu('delete-message'),
				{ botToken: 'tok', db: fakeDb(true) },
				() => {}
			);
			expect(res.data.content).toContain(text);
		}
	});

	it("queues the author's cleanup for delete-messages-from and defers the reply", async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('[]', { status: 200 }))
		);
		const queued: Promise<unknown>[] = [];
		const author = '500000000000000005';
		const res: any = await handleMessageDeleteCommand(
			menu('delete-messages-from', {
				resolved: { messages: { [MSG]: { author: { id: author } } } },
			}),
			{ botToken: 'tok', db: fakeDb(true) },
			(work) => queued.push(work)
		);
		expect(res).toEqual({ type: 5, data: { flags: 64 } });
		expect(queued).toHaveLength(1);
		await queued[0];
	});
});
