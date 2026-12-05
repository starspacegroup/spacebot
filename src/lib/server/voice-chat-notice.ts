/**
 * The notice the bot leaves in a voice channel's chat when cleanup is on there. It is posted by the
 * minute job (so a channel that was already switched on gets it too), pinned (pinned messages are
 * never cleaned up), and its id is stored so it is never posted twice. Switching cleanup off
 * removes it.
 */

import { log } from '../log.js';
import {
	bumpNoticeTries,
	listNoticesExcept,
	listUnnoticed,
	setNoticeId,
} from '../db/voice-chat-cleanup.js';

const API = 'https://discord.com/api/v10';
/** Posting a notice is 3 requests (check, post, pin); the minute job shares its request with other jobs. */
const PER_RUN = 2;
const MAX_TRIES = 3;
const REMOVE_MAX = 40;

export const NOTICE_TEXT =
	'**This chat is cleaned up.** When someone leaves the voice channel, the messages they posted here ' +
	'are deleted, along with bot messages their commands caused. Pinned messages stay. ' +
	'A server owner can turn this off in the SpaceBot dashboard.';

const headers = (botToken: string) => ({
	Authorization: `Bot ${botToken}`,
	'Content-Type': 'application/json',
});

/**
 * Is this a voice or stage channel of this server? 'unknown' when Discord could not say right now
 * (so the channel is tried again, not stamped); 'no' for another server's channel or a text one.
 */
export async function channelBelongs(
	botToken: string,
	guildId: string,
	channelId: string
): Promise<'yes' | 'no' | 'unknown'> {
	try {
		const res = await fetch(`${API}/channels/${channelId}`, {
			headers: { Authorization: `Bot ${botToken}` },
		});
		if (res.status === 404 || res.status === 403) return 'no';
		if (!res.ok) return 'unknown';
		const ch = (await res.json()) as any;
		return String(ch?.guild_id) === String(guildId) && (ch?.type === 2 || ch?.type === 13)
			? 'yes'
			: 'no';
	} catch {
		return 'unknown';
	}
}

/** Post and pin the notice in up to PER_RUN channels that lack one. */
export async function postNotices(db: any, botToken: string) {
	const pending = await listUnnoticed(db, MAX_TRIES, PER_RUN);
	let posted = 0;
	for (const { guildId, channelId } of pending) {
		await bumpNoticeTries(db, guildId, channelId);
		try {
			// Never post into a channel that is not this server's voice channel.
			if ((await channelBelongs(botToken, guildId, channelId)) !== 'yes') continue;
			const res = await fetch(`${API}/channels/${channelId}/messages`, {
				method: 'POST',
				headers: headers(botToken),
				body: JSON.stringify({ content: NOTICE_TEXT, allowed_mentions: { parse: [] } }),
			});
			if (!res.ok) {
				log.warn('[VoiceChat] Notice not posted:', res.status);
				continue;
			}
			const id = String(((await res.json()) as any)?.id ?? '');
			if (!/^\d{17,20}$/.test(id)) continue;
			// Without the pin the cleanup would take the notice down like any bot message, so a
			// notice that cannot be pinned is removed and tried again later (up to MAX_TRIES).
			const pin = await fetch(`${API}/channels/${channelId}/pins/${id}`, {
				method: 'PUT',
				headers: headers(botToken),
			});
			if (!pin.ok) {
				log.warn('[VoiceChat] Notice not pinned:', pin.status);
				await fetch(`${API}/channels/${channelId}/messages/${id}`, {
					method: 'DELETE',
					headers: { Authorization: `Bot ${botToken}` },
				}).catch(() => {});
				continue;
			}
			await setNoticeId(db, guildId, channelId, id);
			posted++;
		} catch (err) {
			log.warn('[VoiceChat] Notice failed:', err);
		}
	}
	return { posted };
}

/** Take the notice down from channels that are being switched off (best effort). */
export async function removeNotices(db: any, botToken: string, guildId: string, keep: string[]) {
	const gone = (await listNoticesExcept(db, guildId, keep)).slice(0, REMOVE_MAX);
	await Promise.all(
		gone.map(({ channelId, messageId }) =>
			fetch(`${API}/channels/${channelId}/messages/${messageId}`, {
				method: 'DELETE',
				headers: { Authorization: `Bot ${botToken}` },
			}).catch(() => {})
		)
	);
}
