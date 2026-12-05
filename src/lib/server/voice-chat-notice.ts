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
/** Posting a notice is 2 requests; the minute job shares its request with other jobs. */
const PER_RUN = 3;
const MAX_TRIES = 3;
const REMOVE_MAX = 10;

export const NOTICE_TEXT =
	'**This chat is cleaned up.** When someone leaves the voice channel, the messages they posted here ' +
	'are deleted, along with bot messages their commands caused. Pinned messages stay. ' +
	'A server owner can turn this off in the SpaceBot dashboard.';

const headers = (botToken: string) => ({
	Authorization: `Bot ${botToken}`,
	'Content-Type': 'application/json',
});

/** Post and pin the notice in up to PER_RUN channels that lack one. */
export async function postNotices(db: any, botToken: string) {
	const pending = await listUnnoticed(db, MAX_TRIES, PER_RUN);
	let posted = 0;
	for (const { guildId, channelId } of pending) {
		await bumpNoticeTries(db, guildId, channelId);
		try {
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
			await setNoticeId(db, guildId, channelId, id);
			posted++;
			// Without the pin the cleanup would take the notice down like any bot message.
			const pin = await fetch(`${API}/channels/${channelId}/pins/${id}`, {
				method: 'PUT',
				headers: headers(botToken),
			});
			if (!pin.ok) log.warn('[VoiceChat] Notice not pinned:', pin.status);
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
