/**
 * Voice chat cleanup, the rule part. When a member leaves a voice channel the owner chose, the
 * bot deletes what that member posted in the channel's chat. Pure: the gateway fetches the
 * messages and does the deleting, this decides which ones and how.
 *
 * Discord's bulk delete takes only messages under 14 days old; older ones go one at a time.
 */

export const BULK_MAX_AGE_MS = 14 * 24 * 3600 * 1000 - 3600 * 1000; // an hour inside the limit
/** Older messages are deleted singly, so cap them to stay inside Discord's rate limits. */
export const MAX_SINGLE_DELETES = 25;
/** How many recent messages of the channel one cleanup looks through. */
export const MAX_SCAN = 500;

export interface ChatMessage {
	id: string;
	authorId: string;
	createdAt: number;
	pinned?: boolean;
	bot?: boolean;
	/**
	 * For a message from this bot only: the person it answered, by slash command (interaction) or by
	 * replying to their message. Their cleanup removes these too.
	 */
	triggeredBy?: string | null;
	/** Gateway only: the message this one replies to, resolved to triggeredBy once all are read. */
	replyTo?: string | null;
}

/** The bot's own user id: the first segment of a bot token is that id in base64. */
export function botIdFromToken(token: string): string | null {
	try {
		const id = atob(String(token).split('.')[0] ?? '');
		return /^\d{17,20}$/.test(id) ? id : null;
	} catch {
		return null;
	}
}

/**
 * Whose message this counts as: a person's own, or the person this bot's message answered.
 * Null for any other bot's message, which no cleanup touches.
 */
export function ownerOf(m: ChatMessage): string | null {
	return m.bot ? (m.triggeredBy ?? null) : m.authorId;
}

/**
 * The messages to remove, split by how they can be deleted: one person's (the leaver's), or
 * everyone's when `userId` is null. Pinned messages are never removed.
 */
export function planCleanup(
	messages: ChatMessage[],
	userId: string | null,
	now: number,
	maxSingle = MAX_SINGLE_DELETES
) {
	const mine = messages.filter(
		(m) => !m.pinned && (userId === null || m.authorId === userId || m.triggeredBy === userId)
	);
	const bulk: string[] = [];
	const single: string[] = [];
	for (const m of mine) {
		if (now - m.createdAt < BULK_MAX_AGE_MS) bulk.push(m.id);
		else if (single.length < maxSingle) single.push(m.id);
	}
	return { bulk, single };
}

/** Chunks of at most 100 ids (Discord's bulk delete takes 2 to 100). A lone id goes single. */
export function bulkChunks(ids: string[]): { bulk: string[][]; single: string[] } {
	const bulk: string[][] = [];
	for (let i = 0; i < ids.length; i += 100) bulk.push(ids.slice(i, i + 100));
	const last = bulk[bulk.length - 1];
	if (last && last.length === 1) {
		bulk.pop();
		return { bulk, single: last };
	}
	return { bulk, single: [] };
}

/**
 * When cleanup is switched on for a channel: everything people who are not in the voice channel
 * right now have posted there. Other bots' messages and pinned ones stay; this bot's replies to someone who is gone go too.
 */
export function planAbsent(
	messages: ChatMessage[],
	present: Set<string>,
	now: number,
	maxSingle = MAX_SINGLE_DELETES
) {
	const rest = messages.filter((m) => {
		const owner = ownerOf(m);
		return owner !== null && !present.has(owner);
	});
	return planCleanup(rest, null, now, maxSingle);
}
