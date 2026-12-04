/**
 * /clearchat channel:<voice channel> [user:<member>]: delete the messages in a voice channel's
 * chat. For server owners: off until a server turns it on from Commands, and only people with
 * Manage Server may run it. Pinned messages stay. Looks through the latest MAX_SCAN messages.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import {
	MAX_SCAN,
	bulkChunks,
	planAbsent,
	planCleanup,
	type ChatMessage,
} from './voice-chat-cleanup.js';

const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;
const API = 'https://discord.com/api/v10';
const NO_MENTIONS = { parse: [] as string[] };
/** The slash command may delete more singly than the automatic cleanup: a person asked for it. */
const MAX_SINGLE = 50;

const say = (content: string) => ({
	type: 4,
	data: { content, flags: 64, allowed_mentions: NO_MENTIONS },
});

function mayManage(permissions: unknown): boolean {
	try {
		const bits = BigInt(String(permissions ?? '0'));
		return (bits & ADMINISTRATOR) === ADMINISTRATOR || (bits & MANAGE_GUILD) === MANAGE_GUILD;
	} catch {
		return false;
	}
}

const DISCORD_EPOCH = 1420070400000n;
const createdAt = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

async function call(botToken: string, path: string, init: RequestInit = {}) {
	return fetch(`${API}${path}`, {
		...init,
		headers: {
			Authorization: `Bot ${botToken}`,
			...(init.body ? { 'Content-Type': 'application/json' } : {}),
		},
	});
}

/** Read up to MAX_SCAN of the channel's newest messages. */
async function readMessages(botToken: string, channelId: string): Promise<ChatMessage[] | string> {
	const out: ChatMessage[] = [];
	let before = '';
	while (out.length < MAX_SCAN) {
		const res = await call(
			botToken,
			`/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ''}`
		);
		if (res.status === 403)
			return 'I need View Channel, Read Message History and Manage Messages there.';
		if (!res.ok) return "I couldn't read that chat. Try again soon.";
		const page = (await res.json()) as any[];
		for (const m of page) {
			out.push({
				id: String(m.id),
				authorId: String(m.author?.id ?? ''),
				createdAt: createdAt(String(m.id)),
				pinned: Boolean(m.pinned),
				bot: Boolean(m.author?.bot),
			});
		}
		if (page.length < 100) break;
		before = String(page[page.length - 1].id);
	}
	return out;
}

async function clearWith(
	botToken: string,
	channelId: string,
	pick: (messages: ChatMessage[]) => { bulk: string[]; single: string[] }
): Promise<string> {
	const messages = await readMessages(botToken, channelId);
	if (typeof messages === 'string') return messages;
	const plan = pick(messages);
	const chunks = bulkChunks(plan.bulk);
	const single = [...chunks.single, ...plan.single];
	let deleted = 0;
	for (const ids of chunks.bulk) {
		const res = await call(botToken, `/channels/${channelId}/messages/bulk-delete`, {
			method: 'POST',
			body: JSON.stringify({ messages: ids }),
		});
		if (res.ok) deleted += ids.length;
		else if (res.status === 403) return 'I need Manage Messages in that channel.';
		else log.warn('[ClearChat] bulk delete failed:', res.status);
	}
	for (const id of single) {
		const res = await call(botToken, `/channels/${channelId}/messages/${id}`, {
			method: 'DELETE',
		});
		if (res.ok) deleted++;
	}
	const kept = messages.filter((m) => m.pinned).length;
	if (!deleted) return 'There was nothing to delete.';
	return `Deleted ${deleted} message${deleted === 1 ? '' : 's'}${kept ? `. ${kept} pinned ${kept === 1 ? 'message was' : 'messages were'} kept` : ''}.`;
}

const clear = (botToken: string, channelId: string, userId: string | null) =>
	clearWith(botToken, channelId, (m) => planCleanup(m, userId, Date.now(), MAX_SINGLE));

/** Cleanup was just switched on for this channel: remove what people who are not in it posted. */
export const clearAbsent = (botToken: string, channelId: string, present: Set<string>) =>
	clearWith(botToken, channelId, (m) => planAbsent(m, present, Date.now(), MAX_SINGLE));

export function handleClearChatCommand(
	body: any,
	env: { botToken?: string; db?: any },
	after: (work: Promise<unknown>) => void
) {
	if (!env.botToken || !env.db) return say('This is not set up on this bot.');
	if (!mayManage(body.member?.permissions)) {
		return say('Only people with Manage Server can clear a voice chat.');
	}
	const opts = Object.fromEntries((body.data?.options ?? []).map((o: any) => [o.name, o.value]));
	const channelId = String(opts.channel ?? '');
	const target = opts.user ? String(opts.user) : null;
	const guildId = String(body.guild_id ?? '');
	if (!/^\d{17,20}$/.test(channelId)) return say('Pick a voice channel.');
	// The channel must be in this server: a resolved channel carries its guild's id.
	const resolved = body.data?.resolved?.channels?.[channelId];
	if (!resolved || (resolved.type !== 2 && resolved.type !== 13)) {
		return say('Pick a voice channel.');
	}
	const token = env.botToken;
	after(
		(async () => {
			let text: string;
			try {
				if (!(await getCommandByName(env.db, 'clearchat', guildId))) {
					text = '/clearchat is not turned on in this server.';
				} else {
					text = await clear(token, channelId, target);
				}
			} catch (err) {
				log.error('[ClearChat] failed:', err);
				text = 'Something went wrong. Try again.';
			}
			await fetch(`${API}/webhooks/${body.application_id}/${body.token}/messages/@original`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ content: text, allowed_mentions: NO_MENTIONS }),
			}).catch(() => {});
		})()
	);
	return { type: 5, data: { flags: 64 } };
}
