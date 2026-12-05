/**
 * Message commands for moderators, in the Apps menu when right-clicking a message:
 *
 *   delete-message         delete that message
 *   delete-messages-from   delete what its author posted in this channel (newest 300 looked at,
 *                          pinned messages stay, bot messages their commands caused go too)
 *
 * Both also take a slash form (`message:` link or id, `user:`). Off until a server turns them on
 * from Commands; who may run them is the same gate as every command (permission level and role
 * rules, checked before the interaction gets here), starting at Manage Messages.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import { clear } from './clearchat-command.js';

const API = 'https://discord.com/api/v10';
const NO_MENTIONS = { parse: [] as string[] };
const MESSAGE_COMMAND = 3;

export const DELETE_ONE = 'delete-message';
export const DELETE_FROM = 'delete-messages-from';
export const isMessageDeleteCommand = (name: unknown) =>
	name === DELETE_ONE || name === DELETE_FROM;

const say = (content: string) => ({
	type: 4,
	data: { content, flags: 64, allowed_mentions: NO_MENTIONS },
});

/**
 * A message from what someone typed: a bare id (in this channel) or a message link. A link to
 * another server is refused here; the handler also refuses a link to another channel.
 */
export function parseMessageRef(
	input: unknown,
	guildId: string,
	channelId: string
): { channelId: string; messageId: string } | null {
	const text = String(input ?? '').trim();
	if (/^\d{17,20}$/.test(text)) return { channelId, messageId: text };
	const link = text.match(
		/^<?https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})>?$/
	);
	if (!link || link[1] !== guildId) return null;
	return { channelId: link[2], messageId: link[3] };
}

export async function handleMessageDeleteCommand(
	body: any,
	env: { botToken?: string; db?: any },
	after: (work: Promise<unknown>) => void
) {
	const data = body.data ?? {};
	const guildId = String(body.guild_id ?? '');
	const channelId = String(body.channel_id ?? body.channel?.id ?? '');
	if (!env.botToken || !env.db) return say('This is not set up on this bot.');
	if (!/^\d{17,20}$/.test(channelId)) return say('Use this in a server channel.');
	try {
		if (!(await getCommandByName(env.db, data.name, guildId))) {
			return say(`/${data.name} is not turned on in this server.`);
		}
	} catch (err) {
		log.error('[MessageDelete] lookup failed:', err);
		return say('Something went wrong. Try again.');
	}
	const opts = Object.fromEntries((data.options ?? []).map((o: any) => [o.name, o.value]));
	const fromMenu = data.type === MESSAGE_COMMAND && data.target_id;
	const token = env.botToken;

	if (data.name === DELETE_ONE) {
		const ref = fromMenu
			? { channelId, messageId: String(data.target_id) }
			: parseMessageRef(opts.message, guildId, channelId);
		if (!ref) return say('Give me a message link from this server, or a message id.');
		// The permission check above is for the channel the command was run in, so it can only
		// reach messages there: a link or id from another channel (or server) is refused.
		if (ref.channelId !== channelId) {
			return say(
				'That message is in another channel. Run this in the same channel as the message.'
			);
		}
		try {
			const res = await fetch(`${API}/channels/${ref.channelId}/messages/${ref.messageId}`, {
				method: 'DELETE',
				headers: { Authorization: `Bot ${token}` },
			});
			if (res.ok) return say('Deleted.');
			if (res.status === 404) return say('That message is already gone.');
			if (res.status === 403) return say('I need Manage Messages in that channel.');
			if (res.status === 429)
				return say('Discord asked me to slow down. Try again in a moment.');
		} catch (err) {
			log.error('[MessageDelete] delete failed:', err);
		}
		return say("I couldn't delete that message. Try again soon.");
	}

	// delete-messages-from: the person is the chosen option, or the author of the message clicked.
	const target = String(
		(fromMenu && data.resolved?.messages?.[String(data.target_id)]?.author?.id) ||
			opts.user ||
			''
	);
	if (!/^\d{17,20}$/.test(target)) return say('Pick a person.');
	after(
		(async () => {
			let text: string;
			try {
				text = (await clear(token, channelId, target)).text;
			} catch (err) {
				log.error('[MessageDelete] failed:', err);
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
