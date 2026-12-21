/**
 * Telling people about tokens they earned: a message in the token's channel and/or a DM, written
 * from the owner's template. Sent with allowed_mentions limited to the one member, so a token
 * name or template can never ping anyone else.
 */

import { log } from '../log.js';
import { awardForVoiceMinute, mayAnnounce, type Award } from '../db/tokens.js';
import { DEFAULT_ANNOUNCE_TEXT, renderAnnouncement } from '../tokens/engine.js';

const API = 'https://discord.com/api/v10';

/** Most announcements sent in one pass (a request budget, not a rule): milestones go first. */
export const ANNOUNCE_MAX = 5;

export const announcementText = (a: Award) =>
	renderAnnouncement(a.token.announceText || DEFAULT_ANNOUNCE_TEXT, {
		userId: a.userId,
		userName: a.userName,
		token: a.token,
		amount: a.amount,
		balance: a.after,
		milestone: a.milestone,
		reason: a.reason,
	});

async function post(botToken: string, channelId: string, content: string, userId: string) {
	const res = await fetch(`${API}/channels/${channelId}/messages`, {
		method: 'POST',
		headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ content, allowed_mentions: { users: [userId] } }),
	});
	if (!res.ok) log.warn('[Tokens] announcement not sent:', res.status);
	return res.ok;
}

async function dm(botToken: string, userId: string, content: string) {
	const open = await fetch(`${API}/users/@me/channels`, {
		method: 'POST',
		headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ recipient_id: userId }),
	});
	if (!open.ok) return false; // DMs closed: nothing to do
	const channel = (await open.json()) as any;
	if (!channel?.id) return false;
	return post(botToken, String(channel.id), content, userId);
}

/** Send the announcements the awards call for. Never throws. */
export async function sendAnnouncements(db: any, botToken: string, awards: Award[]) {
	let sent = 0;
	let tried = 0;
	try {
		const ordered = [...awards].sort(
			(a, b) => Number(b.milestone !== undefined) - Number(a.milestone !== undefined)
		);
		for (const a of ordered) {
			// Each try costs a database call, sent or not: stop after a few.
			if (sent >= ANNOUNCE_MAX || tried >= ANNOUNCE_MAX * 3) break;
			tried++;
			// A token that announces nothing says nothing, whatever channel or DM it has set.
			if (a.token.announceMode === 'off') continue;
			const wantsChannel = !!a.token.announceChannelId;
			if (!wantsChannel && !a.token.dmMember) continue;
			if (!(await mayAnnounce(db, a))) continue;
			const text = announcementText(a);
			if (wantsChannel) await post(botToken, a.token.announceChannelId!, text, a.userId);
			if (a.token.dmMember) await dm(botToken, a.userId, text).catch(() => false);
			sent++;
		}
	} catch (err) {
		log.warn('[Tokens] announcing failed:', err);
	}
	return sent;
}

/** The minute job: everyone in voice earns toward their voice rules, then the news goes out. */
export async function runVoiceTokens(db: any, botToken: string) {
	const awards = await awardForVoiceMinute(db);
	const announced = awards.length ? await sendAnnouncements(db, botToken, awards) : 0;
	return { awarded: awards.length, announced };
}
