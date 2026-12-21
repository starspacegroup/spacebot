/**
 * Renaming a channel from an automation, safely.
 *
 * Discord allows two name changes per channel every ten minutes; a third is refused (429) and,
 * worse, keeps the channel's limit busy. An automation that renames on every voice join or leave
 * would hit that all the time. So a rename goes through here:
 *
 *   - the channel's original name is remembered the first time, so "restore" can put it back;
 *   - if two renames were applied in the last ten minutes the new name waits, and the newest wait
 *     replaces the older one (a channel that changed five times in a minute gets the last name,
 *     once); the minute job applies it when the window opens;
 *   - a name that is already the channel's name is not sent at all.
 *
 * The rules (`renameAllowance`, `cleanChannelName`) are pure; `requestRename` does the I/O it is given.
 */

import {
	deleteRename,
	getRename,
	listPendingRenames,
	saveRename,
	type RenameRow,
} from '../db/channel-renames.js';

/** Discord's limit: two name changes per channel per ten minutes (plus a margin for clock skew). */
export const RENAME_LIMIT = 2;
export const RENAME_WINDOW_MS = 10 * 60_000 + 5_000;

/** May a rename go out now? If not, `at` is when the window opens. */
export function renameAllowance(applied: number[], now: number): { ok: boolean; at: number } {
	const recent = applied.filter((t) => now - t < RENAME_WINDOW_MS).sort((a, b) => a - b);
	if (recent.length < RENAME_LIMIT) return { ok: true, at: now };
	return { ok: false, at: recent[recent.length - RENAME_LIMIT] + RENAME_WINDOW_MS };
}

/** A name Discord will take: no control characters, one line, 1 to 100 characters; null if nothing is left. */
export function cleanChannelName(raw: unknown): string | null {
	const text = String(raw ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	const clipped = [...text].slice(0, 100).join('').trim();
	return clipped || null;
}

export type RenameIO = {
	/** The channel's name right now; null if the channel is gone or in another server; throws if it could not be read this time. */
	getName(channelId: string): Promise<string | null>;
	/** Set the name. `limited` means Discord refused for the rate limit. */
	setName(
		channelId: string,
		name: string
	): Promise<{ ok: boolean; limited?: boolean; error?: string }>;
};

export type RenameResult = {
	success: boolean;
	/** applied now, queued for later, nothing to do, or failed */
	outcome: 'applied' | 'queued' | 'unchanged' | 'failed';
	message?: string;
	/** The channel no longer exists (or is not this server's): nothing will ever be renamed. */
	gone?: boolean;
};

type Request = {
	db: any;
	io: RenameIO;
	guildId: string;
	channelId: string;
	/** `set` renames to `name`; `restore` puts the original name back. */
	mode: 'set' | 'restore';
	name?: string | null;
	now?: number;
};

export async function requestRename(req: Request): Promise<RenameResult> {
	const { db, io, guildId, channelId } = req;
	const now = req.now ?? Date.now();
	let live: string | null;
	try {
		live = await io.getName(channelId);
	} catch {
		return {
			success: false,
			outcome: 'failed',
			message: 'Could not read the channel right now',
		};
	}
	if (live === null) {
		return { success: false, outcome: 'failed', message: 'Channel not found', gone: true };
	}

	let row = await getRename(db, guildId, channelId);
	let desired: string;
	if (req.mode === 'restore') {
		if (!row)
			return { success: true, outcome: 'unchanged', message: 'This channel was not renamed' };
		desired = row.originalName;
	} else {
		const clean = cleanChannelName(req.name);
		if (!clean) return { success: false, outcome: 'failed', message: 'The new name is empty' };
		desired = clean;
		// Remember what it was called before anything of ours touched it. If a restore is queued,
		// the original is already known; never overwrite it with one of our own names.
		row ??= {
			guildId,
			channelId,
			originalName: live,
			pendingName: null,
			restoring: false,
			appliedLog: [],
		};
	}

	const restoring = req.mode === 'restore';
	if (desired === live) {
		// Already right: drop what waits, and a finished restore leaves no row.
		if (restoring) await deleteRename(db, guildId, channelId);
		else await saveRename(db, { ...row, pendingName: null, restoring: false });
		return { success: true, outcome: 'unchanged' };
	}

	const allow = renameAllowance(row.appliedLog, now);
	if (allow.ok) {
		const res = await io.setName(channelId, desired);
		if (res.ok) {
			if (restoring) await deleteRename(db, guildId, channelId);
			else
				await saveRename(db, {
					...row,
					pendingName: null,
					restoring: false,
					appliedLog: [...row.appliedLog, now],
				});
			return { success: true, outcome: 'applied' };
		}
		if (!res.limited) {
			return {
				success: false,
				outcome: 'failed',
				message: res.error ?? 'Could not rename the channel',
			};
		}
		// Discord said no: count it as used so nothing tries again until the window has passed.
		row = { ...row, appliedLog: [...row.appliedLog, now, now].slice(-10) };
	}
	await saveRename(db, { ...row, pendingName: desired, restoring });
	return {
		success: true,
		outcome: 'queued',
		message: 'Queued: Discord allows two renames per channel every ten minutes',
	};
}

/**
 * The minute job: apply waiting renames whose window has opened. Each attempt costs two Discord
 * requests, so at most `max` attempts (not just successes) run per pass, and a row that cannot be
 * done right now goes to the back of the line. Only a channel that is gone loses its row.
 */
export async function drainRenames(
	db: any,
	ioFor: (guildId: string) => RenameIO,
	max = 5,
	now = Date.now()
) {
	const waiting = await listPendingRenames(db, 20);
	let applied = 0;
	let tried = 0;
	for (const row of waiting) {
		if (tried >= max) break;
		if (!row.pendingName || !renameAllowance(row.appliedLog, now).ok) continue;
		tried++;
		const res = await requestRename({
			db,
			io: ioFor(row.guildId),
			guildId: row.guildId,
			channelId: row.channelId,
			mode: row.restoring ? 'restore' : 'set',
			name: row.pendingName,
			now,
		});
		if (res.outcome === 'applied') applied++;
		else if (res.outcome === 'failed') {
			if (res.gone) await deleteRename(db, row.guildId, row.channelId);
			else await saveRename(db, row); // touches updated_at: it waits behind the others
		}
	}
	return { applied, tried, waiting: waiting.length };
}

export type { RenameRow };
