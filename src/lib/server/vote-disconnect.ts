/**
 * /votedisconnect user:<member>: the people in a voice channel vote to disconnect one of them.
 *
 * Off until a server turns it on from Commands. The electorate is whoever is in the channel
 * right now, minus the person being voted on and minus bots; it is recounted on every press, so
 * people leaving or arriving change the bar. The vote closes by itself when the outcome is
 * fixed, or after two minutes (checked when a button is pressed: there is no sweep). Passing
 * disconnects the person, nothing more: they can rejoin. See docs/vote-disconnect.md.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import { logEvent } from '../db/logger.js';

const EPHEMERAL = 64;
const RESPOND_MESSAGE = 4;
const RESPOND_UPDATE = 7;
const ADMINISTRATOR = 1n << 3n;
const NO_MENTIONS = { parse: [] as string[] };

/** How long a vote stays open. */
export const VOTE_WINDOW_SECONDS = 120;
/** A person may start one vote this often. */
export const STARTER_COOLDOWN_SECONDS = 300;
/** A person may be put to a vote this often, however the last one ended. */
export const TARGET_COOLDOWN_SECONDS = 600;
/** Fewest people who must be able to vote (everyone but the target). */
export const MIN_ELECTORATE = 2;

// ---------------------------------------------------------------------------
// The rule, pure
// ---------------------------------------------------------------------------

/** Yes votes needed to pass: a strict majority of the electorate, and never fewer than two. */
export function votesNeeded(eligible: number): number {
	return Math.max(2, Math.floor(Math.max(0, eligible) / 2) + 1);
}

export type Verdict = 'pass' | 'fail' | 'open';

/**
 * Where a vote stands. `yes` and `no` count only people who are eligible now.
 * It passes once yes reaches the bar, fails once the bar is out of reach, and is open between.
 */
export function verdict(eligible: number, yes: number, no: number): Verdict {
	const need = votesNeeded(eligible);
	if (yes >= need) return 'pass';
	const undecided = Math.max(0, eligible - yes - no);
	if (yes + undecided < need) return 'fail';
	return 'open';
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

interface VoteRow {
	id: number;
	guild_id: string;
	channel_id: string;
	target_id: string;
	starter_id: string;
	message_id: string | null;
	status: string;
	created_at: string;
	expires_at: string;
}

/** Everyone in a voice channel who may vote on `targetId`: not the target, not a bot. */
export async function listElectorate(
	db: any,
	guildId: string,
	channelId: string,
	targetId: string
): Promise<string[]> {
	const { results } = await db
		.prepare(
			`SELECT v.user_id FROM live_voice_states v
			 LEFT JOIN guild_members_cache m ON m.guild_id = v.guild_id AND m.user_id = v.user_id
			 WHERE v.guild_id = ? AND v.channel_id = ? AND v.user_id != ?
			   AND COALESCE(m.is_bot, 0) = 0`
		)
		.bind(guildId, channelId, targetId)
		.all();
	return (results || []).map((r: any) => String(r.user_id));
}

async function voiceChannelOf(db: any, guildId: string, userId: string): Promise<string | null> {
	const row = await db
		.prepare('SELECT channel_id FROM live_voice_states WHERE guild_id = ? AND user_id = ?')
		.bind(guildId, userId)
		.first();
	return row?.channel_id ? String(row.channel_id) : null;
}

async function getVote(db: any, id: number): Promise<VoteRow | null> {
	return (
		(await db.prepare('SELECT * FROM vote_disconnects WHERE id = ?').bind(id).first()) ?? null
	);
}

async function tally(db: any, voteId: number, electorate: string[]) {
	const { results } = await db
		.prepare('SELECT user_id, yes FROM vote_disconnect_ballots WHERE vote_id = ?')
		.bind(voteId)
		.all();
	const eligible = new Set(electorate);
	let yes = 0;
	let no = 0;
	for (const row of results || []) {
		if (!eligible.has(String((row as any).user_id))) continue;
		if ((row as any).yes) yes += 1;
		else no += 1;
	}
	return { yes, no };
}

async function setStatus(db: any, id: number, status: string): Promise<boolean> {
	// Only an open vote moves: a second press racing the first must not act twice.
	const res = await db
		.prepare(
			`UPDATE vote_disconnects SET status = ?, resolved_at = CURRENT_TIMESTAMP
			 WHERE id = ? AND status = 'open'`
		)
		.bind(status, id)
		.run();
	return (res?.meta?.changes ?? res?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const say = (content: string) => ({
	type: RESPOND_MESSAGE,
	data: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS },
});

function buttons(id: number, disabled = false) {
	return [
		{
			type: 1,
			components: [
				{ type: 2, style: 4, label: 'Disconnect', custom_id: `votedc:yes:${id}`, disabled },
				{ type: 2, style: 2, label: 'Keep', custom_id: `votedc:no:${id}`, disabled },
			],
		},
	];
}

function openCard(vote: VoteRow, eligible: number, yes: number, no: number) {
	const need = votesNeeded(eligible);
	const closes = Math.floor(new Date(vote.expires_at.replace(' ', 'T') + 'Z').getTime() / 1000);
	return {
		content:
			`🗳️ <@${vote.starter_id}> started a vote to disconnect <@${vote.target_id}> from <#${vote.channel_id}>.\n` +
			`Only people in the channel can vote. **${yes}** of ${need} needed to disconnect · ${no} to keep · closes <t:${closes}:R>.`,
		components: buttons(vote.id),
		allowed_mentions: NO_MENTIONS,
	};
}

function closedCard(vote: VoteRow, outcome: string) {
	return {
		content: `🗳️ Vote to disconnect <@${vote.target_id}>: ${outcome}`,
		components: buttons(vote.id, true),
		allowed_mentions: NO_MENTIONS,
	};
}

// ---------------------------------------------------------------------------
// /votedisconnect
// ---------------------------------------------------------------------------

function isAdministrator(permissions: unknown): boolean {
	try {
		return (BigInt(String(permissions ?? '0')) & ADMINISTRATOR) === ADMINISTRATOR;
	} catch {
		return false;
	}
}

export async function handleVoteDisconnectCommand(
	body: any,
	db: any,
	schedule?: (work: Promise<unknown>) => void
) {
	const guildId = body.guild_id;
	if (!guildId) return say('/votedisconnect only works inside a server.');
	if (!db) return say('The database is not available right now.');

	// Off until a server turns it on (per-server override, else the built-in's own switch).
	if (!(await getCommandByName(db, 'votedisconnect', guildId)))
		return say('/votedisconnect is not turned on in this server.');

	const starterId = String(body.member?.user?.id ?? body.user?.id ?? '');
	const targetId = String(
		(body.data?.options ?? []).find((o: any) => o.name === 'user')?.value ?? ''
	);
	if (!starterId || !targetId) return say('Pick the person to vote on.');
	if (targetId === starterId) return say('You can just leave the channel yourself.');

	const resolvedUser = body.data?.resolved?.users?.[targetId];
	if (resolvedUser?.bot) return say('Bots can’t be voted out.');

	const channelId = await voiceChannelOf(db, guildId, starterId);
	if (!channelId) return say('Join a voice channel first. Only people in it can start a vote.');
	if ((await voiceChannelOf(db, guildId, targetId)) !== channelId)
		return say('That person isn’t in your voice channel.');

	const owner = await db
		.prepare('SELECT owner_id FROM guild_metadata WHERE guild_id = ?')
		.bind(guildId)
		.first();
	if (owner?.owner_id && String(owner.owner_id) === targetId)
		return say('The server owner can’t be voted out.');
	if (isAdministrator(body.data?.resolved?.members?.[targetId]?.permissions))
		return say('Administrators can’t be voted out. Ask a moderator instead.');

	const electorate = await listElectorate(db, guildId, channelId, targetId);
	if (electorate.length < MIN_ELECTORATE)
		return say(
			`A vote needs at least ${MIN_ELECTORATE} other people in the channel besides the one being voted on.`
		);

	const open = await db
		.prepare(
			`SELECT id FROM vote_disconnects
			 WHERE guild_id = ? AND channel_id = ? AND status = 'open' AND expires_at > datetime('now')`
		)
		.bind(guildId, channelId)
		.first();
	if (open) return say('There is already a vote open in this channel.');

	const recentStarter = await db
		.prepare(
			`SELECT 1 AS ok FROM vote_disconnects WHERE guild_id = ? AND starter_id = ?
			 AND created_at > datetime('now', ?)`
		)
		.bind(guildId, starterId, `-${STARTER_COOLDOWN_SECONDS} seconds`)
		.first();
	if (recentStarter) return say('You started a vote a moment ago. Give it a few minutes.');

	const recentTarget = await db
		.prepare(
			`SELECT 1 AS ok FROM vote_disconnects WHERE guild_id = ? AND target_id = ?
			 AND created_at > datetime('now', ?)`
		)
		.bind(guildId, targetId, `-${TARGET_COOLDOWN_SECONDS} seconds`)
		.first();
	if (recentTarget) return say('That person was put to a vote recently. Try again later.');

	const inserted = await db
		.prepare(
			`INSERT INTO vote_disconnects (guild_id, channel_id, target_id, starter_id, expires_at)
			 VALUES (?, ?, ?, ?, datetime('now', ?))`
		)
		.bind(guildId, channelId, targetId, starterId, `+${VOTE_WINDOW_SECONDS} seconds`)
		.run();
	const id = Number(inserted?.meta?.last_row_id ?? inserted?.lastRowId);
	// The starter is in the electorate unless they are a bot, so their yes counts.
	await db
		.prepare('INSERT INTO vote_disconnect_ballots (vote_id, user_id, yes) VALUES (?, ?, 1)')
		.bind(id, starterId)
		.run();

	const vote = (await getVote(db, id)) as VoteRow;
	const { yes, no } = await tally(db, id, electorate);

	// The card is the interaction's own reply, so its message id only exists once Discord has
	// posted it. Fetch it after the reply goes back, so the sweep can close the card at expiry.
	if (schedule && body.application_id && body.token) {
		schedule(
			(async () => {
				try {
					const res = await fetch(
						`https://discord.com/api/v10/webhooks/${body.application_id}/${body.token}/messages/@original`
					);
					if (!res.ok) throw new Error(`@original ${res.status}`);
					const msg: any = await res.json();
					if (msg?.id)
						await db
							.prepare('UPDATE vote_disconnects SET message_id = ? WHERE id = ?')
							.bind(String(msg.id), id)
							.run();
				} catch (err: any) {
					log.warn(
						`[VoteDisconnect] Could not resolve the card for #${id}: ${err?.message}`
					);
				}
			})()
		);
	}
	return { type: RESPOND_MESSAGE, data: openCard(vote, electorate.length, yes, no) };
}

// ---------------------------------------------------------------------------
// The buttons
// ---------------------------------------------------------------------------

export async function handleVoteDisconnectComponent(body: any, db: any, discord?: any) {
	const [, kind, idText] = String(body.data?.custom_id ?? '').split(':');
	const id = Number(idText);
	const voterId = String(body.member?.user?.id ?? body.user?.id ?? '');
	if (!db || !Number.isInteger(id) || !voterId || (kind !== 'yes' && kind !== 'no'))
		return say('That button has expired.');

	const vote = await getVote(db, id);
	if (!vote) return say('That vote is gone.');
	const update = (data: any) => ({ type: RESPOND_UPDATE, data });

	if (vote.status !== 'open') return say('That vote has already closed.');
	// Turning the command off stops votes already in flight, not just new ones.
	if (!(await getCommandByName(db, 'votedisconnect', vote.guild_id)))
		return say('/votedisconnect has been turned off in this server.');
	if (!vote.message_id && body.message?.id)
		await db
			.prepare(
				'UPDATE vote_disconnects SET message_id = ? WHERE id = ? AND message_id IS NULL'
			)
			.bind(String(body.message.id), id)
			.run();
	const expired = new Date(vote.expires_at.replace(' ', 'T') + 'Z').getTime() <= Date.now();
	if (expired) {
		if (await setStatus(db, id, 'expired'))
			return update(closedCard(vote, 'ran out of time, nobody was disconnected.'));
		return say('That vote has already closed.');
	}

	if (voterId === vote.target_id) return say('You can’t vote on your own disconnect.');
	if ((await voiceChannelOf(db, vote.guild_id, voterId)) !== vote.channel_id)
		return say('Only people in that voice channel can vote.');

	await db
		.prepare(
			`INSERT INTO vote_disconnect_ballots (vote_id, user_id, yes) VALUES (?, ?, ?)
			 ON CONFLICT(vote_id, user_id) DO UPDATE SET yes = excluded.yes`
		)
		.bind(id, voterId, kind === 'yes' ? 1 : 0)
		.run();

	const electorate = await listElectorate(db, vote.guild_id, vote.channel_id, vote.target_id);
	const { yes, no } = await tally(db, id, electorate);
	const result = verdict(electorate.length, yes, no);

	if (result === 'open') return update(openCard(vote, electorate.length, yes, no));

	if (result === 'fail') {
		if (await setStatus(db, id, 'failed'))
			return update(
				closedCard(vote, `**${yes}** to disconnect, **${no}** to keep. It stays.`)
			);
		return say('That vote has already closed.');
	}

	// Passed: close it first so a second press cannot disconnect twice.
	if (!(await setStatus(db, id, 'passed'))) return say('That vote has already closed.');
	const outcome = await disconnectTarget(discord, vote);
	await logPassed(db, vote, outcome, { yes, no, eligible: electorate.length });
	if (outcome === 'error') {
		await db
			.prepare(`UPDATE vote_disconnects SET status = 'error' WHERE id = ?`)
			.bind(id)
			.run();
		return update(
			closedCard(
				vote,
				`passed with **${yes}** votes, but I couldn’t disconnect them. I need the Move Members permission.`
			)
		);
	}
	if (outcome === 'gone')
		return update(closedCard(vote, `passed, but they had already left the channel.`));
	return update(
		closedCard(vote, `passed with **${yes}** votes. They were disconnected and can rejoin.`)
	);
}

async function disconnectTarget(discord: any, vote: VoteRow): Promise<'done' | 'gone' | 'error'> {
	if (!discord?.members) return 'error';
	try {
		// The roster can lag: ask Discord where they are right now.
		const state = await discord.members
			.voiceState(vote.guild_id, vote.target_id)
			.catch(() => null);
		if (!state || String(state.channel_id ?? '') !== vote.channel_id) return 'gone';
		await discord.members.setVoiceChannel(
			vote.guild_id,
			vote.target_id,
			null,
			`Vote to disconnect, started by ${vote.starter_id}`
		);
		return 'done';
	} catch (err: any) {
		log.error('[VoteDisconnect] disconnect failed:', err?.message || err);
		return 'error';
	}
}

// ---------------------------------------------------------------------------
// The log, and the sweep that closes votes nobody pressed again
// ---------------------------------------------------------------------------

/** One Logs entry per vote that ended in a disconnect (or tried to). */
async function logPassed(
	db: any,
	vote: VoteRow,
	result: 'done' | 'gone' | 'error',
	counts: { yes: number; no: number; eligible: number }
) {
	await logEvent(db, {
		guild_id: vote.guild_id,
		event_type: 'MEMBER_VOTE_DISCONNECT',
		event_category: 'moderation',
		actor_id: vote.starter_id,
		target_id: vote.target_id,
		channel_id: vote.channel_id,
		details: {
			source: 'vote',
			result:
				result === 'done' ? 'disconnected' : result === 'gone' ? 'already_left' : 'failed',
			yes: counts.yes,
			no: counts.no,
			eligible: counts.eligible,
		},
	}).catch(() => {});
}

/**
 * Close open votes whose two minutes are up and edit their cards, so a card nobody touches does
 * not sit open. Rides the minute quorum sweep. A card whose message id never arrived is closed in
 * the table and left alone in the channel; its buttons then answer "already closed".
 */
export async function sweepVoteDisconnects(db: any, discord: any) {
	const summary = { closed: 0, failed: 0 };
	if (!db) return summary;
	const { results } = await db
		.prepare(
			`SELECT * FROM vote_disconnects WHERE status = 'open' AND expires_at <= datetime('now')`
		)
		.all();
	for (const vote of (results || []) as VoteRow[]) {
		if (!(await setStatus(db, vote.id, 'expired'))) continue;
		summary.closed += 1;
		if (!vote.message_id) continue;
		try {
			await discord?.channels.editMessage(
				vote.channel_id,
				vote.message_id,
				closedCard(vote, 'ran out of time, nobody was disconnected.')
			);
		} catch (err: any) {
			summary.failed += 1;
			log.warn(`[VoteDisconnect] Could not close card for #${vote.id}: ${err?.message}`);
		}
	}
	return summary;
}
