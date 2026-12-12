/** Rows of channel_renames (migration 0119): what a renamed channel used to be called, and what waits. */

export type RenameRow = {
	guildId: string;
	channelId: string;
	originalName: string;
	pendingName: string | null;
	restoring: boolean;
	appliedLog: number[];
};

const parse = (r: any): RenameRow => {
	let log: number[] = [];
	try {
		const v = JSON.parse(r.applied_log ?? '[]');
		if (Array.isArray(v)) log = v.filter((n) => Number.isFinite(n)).slice(-10);
	} catch {
		/* a bad log is an empty one */
	}
	return {
		guildId: String(r.guild_id),
		channelId: String(r.channel_id),
		originalName: String(r.original_name),
		pendingName:
			r.pending_name === null || r.pending_name === undefined ? null : String(r.pending_name),
		restoring: Number(r.restoring) === 1,
		appliedLog: log,
	};
};

export async function getRename(
	db: any,
	guildId: string,
	channelId: string
): Promise<RenameRow | null> {
	const row = await db
		.prepare('SELECT * FROM channel_renames WHERE guild_id = ? AND channel_id = ?')
		.bind(guildId, channelId)
		.first();
	return row ? parse(row) : null;
}

/** Save a row: the original name is written once and never overwritten. */
export async function saveRename(db: any, row: RenameRow): Promise<void> {
	await db
		.prepare(
			`INSERT INTO channel_renames (guild_id, channel_id, original_name, pending_name, restoring, applied_log)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (guild_id, channel_id) DO UPDATE SET
			   pending_name = excluded.pending_name,
			   restoring = excluded.restoring,
			   applied_log = excluded.applied_log,
			   updated_at = datetime('now')`
		)
		.bind(
			row.guildId,
			row.channelId,
			row.originalName,
			row.pendingName,
			row.restoring ? 1 : 0,
			JSON.stringify(row.appliedLog.slice(-10))
		)
		.run();
}

export async function deleteRename(db: any, guildId: string, channelId: string): Promise<void> {
	await db
		.prepare('DELETE FROM channel_renames WHERE guild_id = ? AND channel_id = ?')
		.bind(guildId, channelId)
		.run();
}

/** Renames that are waiting for the limit to open. */
export async function listPendingRenames(db: any, limit: number): Promise<RenameRow[]> {
	const { results } = await db
		.prepare(
			'SELECT * FROM channel_renames WHERE pending_name IS NOT NULL ORDER BY updated_at ASC LIMIT ?'
		)
		.bind(limit)
		.all();
	return (results || []).map(parse);
}
