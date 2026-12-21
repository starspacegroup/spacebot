/**
 * /clearchat channel:<voice channel> [user:<member>]: delete the messages in a voice channel's
 * chat. For server owners: off until a server turns it on from Commands, and only people with
 * Manage Server may run it. Pinned messages stay. Looks through the newest 300 messages per run.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import {
	bumpSweepTries,
	listPendingSweeps,
	listPresentUsers,
	markSwept,
	setSweepCursor,
} from '../db/voice-chat-cleanup.js';
import { channelBelongs, postNotices } from './voice-chat-notice.js';
import { bulkChunks, planAbsent, planCleanup, type ChatMessage } from './voice-chat-cleanup.js';

const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;
const API = 'https://discord.com/api/v10';
const NO_MENTIONS = { parse: [] as string[] };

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

/**
 * One Cloudflare request may make only so many subrequests (50 on the strictest plan), and every
 * Discord call is one. Each pass here stays near 35 including the checks, so it fits with room
 * for the database calls: at most SCAN_PAGES reads, VERIFY_MAX voice checks, BULK_MAX bulk
 * deletes and a cap on single deletes. What a pass cannot finish, the next pass does.
 */
const SCAN_PAGES = 3;
const VERIFY_MAX = 10;
const BULK_MAX = 3;

/**
 * Most waits a pass may spend on Discord's "slow down" (429). A short wait is cheaper than a
 * minute's delay, but each retry is another subrequest, so it is capped.
 */
const MAX_RETRIES = 3;
const MAX_WAIT_MS = 4000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(
	botToken: string,
	path: string,
	init: RequestInit = {},
	budget: { retries: number; lastRetryAfter?: number } = { retries: 0 }
): Promise<Response> {
	const res = await fetch(`${API}${path}`, {
		...init,
		headers: {
			Authorization: `Bot ${botToken}`,
			...(init.body ? { 'Content-Type': 'application/json' } : {}),
		},
	});
	if (res.status !== 429) return res;
	// Wait out a short retry-after once; a long one (or none) is left to the next run.
	const wait = Number(
		(
			(await res
				.clone()
				.json()
				.catch(() => null)) as any
		)?.retry_after
	);
	if (wait > 0) budget.lastRetryAfter = wait; // reported, so the real limit can be seen
	if (budget.retries <= 0 || !(wait > 0) || wait * 1000 > MAX_WAIT_MS) return res;
	budget.retries--;
	await sleep(Math.ceil(wait * 1000) + 100);
	return call(botToken, path, init, budget);
}

type Pass = {
	deleted: number;
	kept: number;
	text: string;
	more: boolean;
	blocked: boolean;
	/** Where the next window starts when this one held nothing to delete and the chat goes further back. */
	next?: string | null;
	/** Failed for a reason that may pass: do not stamp the channel done. */
	retry?: boolean;
	/** People past the verify cap were left alone this pass. */
	unchecked?: number;
};
type Window = { messages: ChatMessage[]; next: string | null };

/**
 * Read SCAN_PAGES * 100 messages, the newest or (with `from`) the ones older than that id. `next` is
 * the id to continue from, or null when the chat has no older messages.
 */
async function readMessages(
	botToken: string,
	channelId: string,
	from = ''
): Promise<Window | Pass> {
	const out: ChatMessage[] = [];
	let before = from;
	let next: string | null = null;
	for (let page = 0; page < SCAN_PAGES; page++) {
		const res = await call(
			botToken,
			`/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ''}`
		);
		if (res.status === 403 || res.status === 404) {
			return fail(
				'I need View Channel, Read Message History and Manage Messages there.',
				true
			);
		}
		if (res.status === 429)
			return fail('Discord asked me to slow down. Try again soon.', false, true);
		if (!res.ok) return fail("I couldn't read that chat. Try again soon.", false, true);
		const rows = (await res.json()) as any[];
		for (const m of rows) {
			const bot = Boolean(m.author?.bot) || Boolean(m.application_id);
			out.push({
				id: String(m.id),
				authorId: String(m.author?.id ?? ''),
				createdAt: createdAt(String(m.id)),
				pinned: Boolean(m.pinned),
				bot,
				// A bot's message belongs to whoever ran the command or whose message it answers.
				triggeredBy: bot
					? String(
							m.interaction_metadata?.user?.id ??
								m.interaction?.user?.id ??
								m.referenced_message?.author?.id ??
								''
						) || null
					: null,
			});
		}
		if (rows.length < 100) {
			next = null;
			break;
		}
		before = String(rows[rows.length - 1].id);
		next = before;
	}
	return { messages: out, next };
}

/** `retry`: it failed for a reason that may pass (Discord busy, a hiccup): leave the channel for the next run. */
const fail = (text: string, blocked: boolean, retry = false): Pass => ({
	deleted: 0,
	kept: 0,
	text,
	more: false,
	blocked,
	retry,
});
const isPass = (v: Window | Pass): v is Pass => !('messages' in v);

/**
 * People who are in this voice channel right now, asked of Discord itself, for the few people
 * a sweep is about to delete. A snapshot of who is in voice can lag or be missing (the gateway
 * down looks the same as an empty channel), and deleting a person who is in the call is the
 * mistake that matters, so anyone Discord does not clearly say is gone is spared.
 */
async function stillHere(
	botToken: string,
	guildId: string,
	channelId: string,
	authors: string[]
): Promise<Set<string> & { unchecked?: number }> {
	const spare: Set<string> & { unchecked?: number } = new Set<string>();
	const checked = authors.slice(0, VERIFY_MAX);
	// Past the cap nobody is checked, so nobody is deleted this pass (the safe direction).
	for (const id of authors.slice(VERIFY_MAX)) spare.add(id);
	spare.unchecked = Math.max(0, authors.length - VERIFY_MAX);
	for (const id of checked) {
		try {
			const res = await call(botToken, `/guilds/${guildId}/voice-states/${id}`);
			if (res.status === 404) continue; // not in voice at all
			if (!res.ok) spare.add(id);
			else if (String(((await res.json()) as any)?.channel_id) === channelId) spare.add(id);
		} catch {
			spare.add(id);
		}
	}
	return spare;
}

async function clearWith(
	botToken: string,
	channelId: string,
	pick: (
		messages: ChatMessage[]
	) => Promise<{ bulk: string[]; single: string[]; unchecked?: number }>,
	from = ''
): Promise<Pass> {
	const win = await readMessages(botToken, channelId, from);
	if (isPass(win)) return win;
	const { messages, next } = win;
	const plan = await pick(messages);
	const budget: { retries: number; lastRetryAfter?: number } = { retries: MAX_RETRIES };
	const chunks = bulkChunks(plan.bulk);
	const single = [...chunks.single, ...plan.single];
	const kept = messages.filter((m) => m.pinned).length;
	let deleted = 0;
	let limited = false;
	let where = '';
	let singles = 0;
	for (const ids of chunks.bulk.slice(0, BULK_MAX)) {
		const res = await call(
			botToken,
			`/channels/${channelId}/messages/bulk-delete`,
			{
				method: 'POST',
				body: JSON.stringify({ messages: ids }),
			},
			budget
		);
		if (res.ok) deleted += ids.length;
		else if (res.status === 403) return fail('I need Manage Messages in that channel.', true);
		else if (res.status === 429) {
			limited = true;
			where = 'bulk delete';
			break;
		} else log.warn('[ClearChat] bulk delete failed:', res.status);
	}
	for (const id of limited ? [] : single) {
		const res = await call(
			botToken,
			`/channels/${channelId}/messages/${id}`,
			{
				method: 'DELETE',
			},
			budget
		);
		if (res.ok) {
			deleted++;
			singles++;
			// Once Discord has rate limited us, deletes of old messages go about one a second: its
			// retry-after alone (0.3 to 0.7 s) kept running into the next 429 after about ten.
			if (budget.lastRetryAfter) await sleep(PACED_DELETE_MS);
		} else if (res.status === 429) {
			limited = true;
			where = 'single delete';
			break;
		}
	}
	const text = limited
		? `Deleted ${deleted} (${singles} one by one). Discord asked me to slow down on ${where}, retry after ${budget.lastRetryAfter ?? '?'}s; ${plan.bulk.length} recent and ${plan.single.length}+ old messages were in this pass. Run it again in a minute.`
		: deleted
			? `Deleted ${deleted} message${deleted === 1 ? '' : 's'}${kept ? `. ${kept} pinned ${kept === 1 ? 'message was' : 'messages were'} kept` : ''}.`
			: 'There was nothing to delete.';
	// Progress or a rate limit means another pass may find more; a pass that deletes nothing is done.
	const unchecked = plan.unchecked ?? 0;
	return {
		deleted,
		kept,
		text: unchecked
			? `${text} ${unchecked} more ${unchecked === 1 ? 'person was' : 'people were'} not checked this time (limit per pass).`
			: text,
		more: limited || deleted > 0,
		blocked: false,
		next,
		unchecked,
	};
}

/** A single pass can delete this many older-than-14-days messages one by one. */
const MAX_SINGLE = 30;
/** The minute job is cheaper per pass: it shares its request with other jobs. */
const SWEEP_SINGLE = 20;
/** The gap between old-message deletes once Discord has asked us to slow down. */
const PACED_DELETE_MS = 1000;

export const clear = (botToken: string, channelId: string, userId: string | null) =>
	clearWith(botToken, channelId, async (m) => planCleanup(m, userId, Date.now(), MAX_SINGLE));

/** Cleanup was just switched on for this channel: remove every bot message and what people who are not in it posted. */
const clearAbsent = (
	botToken: string,
	guildId: string,
	channelId: string,
	present: Set<string>,
	from = ''
) =>
	clearWith(
		botToken,
		channelId,
		async (m) => {
			const candidates = planAbsent(m, present, Date.now(), SWEEP_SINGLE);
			const doomed = new Set([...candidates.bulk, ...candidates.single]);
			// Bot messages all go; only people need checking against Discord.
			const authors = [
				...new Set(m.filter((x) => doomed.has(x.id) && !x.bot).map((x) => x.authorId)),
			];
			const spare = await stillHere(botToken, guildId, channelId, authors);
			const keepIds = new Set(
				m.filter((x) => !x.bot && spare.has(x.authorId)).map((x) => x.id)
			);
			return {
				bulk: candidates.bulk.filter((id) => !keepIds.has(id)),
				single: candidates.single.filter((id) => !keepIds.has(id)),
				unchecked: spare.unchecked ?? 0,
			};
		},
		from
	);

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
					text = (await clear(token, channelId, target)).text;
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

/**
 * The minute job: sweep one unswept cleanup channel per run. A channel is stamped swept when a
 * pass finds nothing left to delete, when the bot cannot reach it, or after MAX_PASSES passes
 * (pinned and bot messages in the newest window are never deleted, so "nothing left" can mean
 * "only what stays"). A rate limit or a full pass leaves it for the next run.
 */
const MAX_PASSES = 1000;

export async function sweepVoiceChat(db: any, botToken: string) {
	// Channels that have no notice yet get it first, so it is pinned before any sweep.
	await postNotices(db, botToken).catch((err) => log.warn('[VoiceChat] Notices failed:', err));
	const pending = await listPendingSweeps(db, 1);
	const done: Array<{ channelId: string; result: string }> = [];
	for (const { guildId, channelId, cursor } of pending) {
		let pass: Pass;
		try {
			// A row must be a voice or stage channel of its own server: anything else is never swept.
			const belongs = await channelBelongs(botToken, guildId, channelId);
			if (belongs === 'no') {
				pass = fail('Not a voice channel of this server.', true);
			} else if (belongs === 'unknown') {
				pass = fail('Could not check the channel; trying again next run.', false, true);
			} else {
				const present = await listPresentUsers(db, guildId, channelId);
				pass = await clearAbsent(botToken, guildId, channelId, present, cursor);
			}
		} catch (err: any) {
			log.warn('[VoiceChat] Sweep failed:', err);
			pass = fail('failed', false, true);
		}
		const tries = await bumpSweepTries(db, guildId, channelId);
		if (pass.retry && tries < MAX_PASSES) {
			// Discord was busy or something hiccuped: nothing was looked at, so try again next run.
		} else if (!pass.blocked && !pass.more && pass.next && tries < MAX_PASSES) {
			// This window held nothing to delete (what stays fills it: people in the call, pins), but
			// the chat goes further back: the next run looks at the older messages.
			await setSweepCursor(db, guildId, channelId, pass.next);
		} else if (pass.blocked || !pass.more || tries >= MAX_PASSES) {
			await markSwept(db, guildId, channelId);
		}
		done.push({ channelId, result: pass.text });
	}
	return { swept: done.length, done };
}
