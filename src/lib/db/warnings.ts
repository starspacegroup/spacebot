/** Warnings given to members. See migration 0122. */

type Db = any;

export type Warning = {
	id: number;
	user_id: string;
	moderator_id: string | null;
	moderator_name: string | null;
	reason: string;
	source: string;
	created_at: string;
};

const MAX_REASON = 400;

export async function addWarning(
	db: Db,
	w: {
		guild_id: string;
		user_id: string;
		moderator_id: string | null;
		moderator_name: string | null;
		reason: string;
		source: 'dashboard' | 'command' | 'automation';
	}
): Promise<{ success: boolean; id?: number; error?: string }> {
	const reason = String(w.reason ?? '')
		.trim()
		.slice(0, MAX_REASON);
	if (!reason) return { success: false, error: 'A warning needs a reason.' };
	try {
		const r = await db
			.prepare(
				`INSERT INTO member_warnings (guild_id, user_id, moderator_id, moderator_name, reason, source)
				 VALUES (?, ?, ?, ?, ?, ?)`
			)
			.bind(w.guild_id, w.user_id, w.moderator_id, w.moderator_name, reason, w.source)
			.run();
		return { success: true, id: r.meta?.last_row_id };
	} catch (error: any) {
		return { success: false, error: error?.message || String(error) };
	}
}

/** The newest warnings for one member. */
export async function listWarnings(
	db: Db,
	guildId: string,
	userId: string,
	limit = 20
): Promise<Warning[]> {
	try {
		const res = await db
			.prepare(
				`SELECT id, user_id, moderator_id, moderator_name, reason, source, created_at
				 FROM member_warnings WHERE guild_id = ? AND user_id = ?
				 ORDER BY id DESC LIMIT ?`
			)
			.bind(guildId, userId, limit)
			.all();
		return (res.results || []) as Warning[];
	} catch {
		return [];
	}
}

/** The newest warnings across the server. */
export async function recentWarnings(db: Db, guildId: string, limit = 50): Promise<Warning[]> {
	try {
		const res = await db
			.prepare(
				`SELECT id, user_id, moderator_id, moderator_name, reason, source, created_at
				 FROM member_warnings WHERE guild_id = ? ORDER BY id DESC LIMIT ?`
			)
			.bind(guildId, limit)
			.all();
		return (res.results || []) as Warning[];
	} catch {
		return [];
	}
}

/** How many warnings each of these members has (members with none are absent). */
export async function warningCounts(
	db: Db,
	guildId: string,
	userIds: string[]
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const CHUNK = 80;
	try {
		for (let i = 0; i < userIds.length; i += CHUNK) {
			const part = userIds.slice(i, i + CHUNK);
			const res = await db
				.prepare(
					`SELECT user_id, COUNT(*) AS n FROM member_warnings
					 WHERE guild_id = ? AND user_id IN (${part.map(() => '?').join(',')})
					 GROUP BY user_id`
				)
				.bind(guildId, ...part)
				.all();
			for (const r of res.results || []) counts.set(String(r.user_id), Number(r.n) || 0);
		}
	} catch {
		// No table yet: no warnings to show.
	}
	return counts;
}

/** Remove one warning (a moderator's mistake). */
export async function deleteWarning(db: Db, guildId: string, id: number): Promise<boolean> {
	try {
		const r = await db
			.prepare('DELETE FROM member_warnings WHERE guild_id = ? AND id = ?')
			.bind(guildId, id)
			.run();
		return (r.meta?.changes ?? 1) > 0;
	} catch {
		return false;
	}
}
