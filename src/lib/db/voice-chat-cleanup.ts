/** Voice channels with chat cleanup on (migration 0111). */

export async function listCleanupChannels(db: any, guildId: string): Promise<string[]> {
	if (!db || !guildId) return [];
	const { results } = await db
		.prepare('SELECT channel_id FROM voice_chat_cleanup WHERE guild_id = ?')
		.bind(guildId)
		.all();
	return (results || []).map((r: any) => String(r.channel_id));
}

/** User ids in this voice channel according to the last live voice snapshot. */
export async function listPresentUsers(
	db: any,
	guildId: string,
	channelId: string
): Promise<Set<string>> {
	const { results } = await db
		.prepare('SELECT user_id FROM live_voice_states WHERE guild_id = ? AND channel_id = ?')
		.bind(guildId, channelId)
		.all();
	return new Set((results || []).map((r: any) => String(r.user_id)));
}

/**
 * Make the set of cleanup channels exactly `channelIds` (the owner's form submits them all).
 * A channel that stays keeps its sweep stamp; a new one starts unswept.
 */
export async function replaceCleanupChannels(
	db: any,
	guildId: string,
	channelIds: string[],
	userId: string
): Promise<void> {
	const ids = [...new Set(channelIds.filter((c) => /^\d{17,20}$/.test(c)))].slice(0, 50);
	const keep = ids.map(() => '?').join(',');
	const statements = [
		ids.length
			? db
					.prepare(
						`DELETE FROM voice_chat_cleanup WHERE guild_id = ? AND channel_id NOT IN (${keep})`
					)
					.bind(guildId, ...ids)
			: db.prepare('DELETE FROM voice_chat_cleanup WHERE guild_id = ?').bind(guildId),
		...ids.map((id) =>
			db
				.prepare(
					'INSERT OR IGNORE INTO voice_chat_cleanup (guild_id, channel_id, enabled_by) VALUES (?, ?, ?)'
				)
				.bind(guildId, id, userId || null)
		),
	];
	await db.batch(statements);
}

/** Channels switched on but not swept yet. */
export async function listPendingSweeps(
	db: any,
	limit = 1
): Promise<Array<{ guildId: string; channelId: string; cursor: string }>> {
	const { results } = await db
		.prepare(
			'SELECT guild_id, channel_id, sweep_cursor FROM voice_chat_cleanup WHERE swept_at IS NULL LIMIT ?'
		)
		.bind(limit)
		.all();
	return (results || []).map((r: any) => ({
		guildId: String(r.guild_id),
		channelId: String(r.channel_id),
		cursor: r.sweep_cursor ? String(r.sweep_cursor) : '',
	}));
}

/** Where the next sweep pass starts reading: the id of the oldest message it has looked at. */
export async function setSweepCursor(
	db: any,
	guildId: string,
	channelId: string,
	cursor: string
): Promise<void> {
	await db
		.prepare(
			'UPDATE voice_chat_cleanup SET sweep_cursor = ? WHERE guild_id = ? AND channel_id = ?'
		)
		.bind(cursor, guildId, channelId)
		.run();
}

/** Stamp a channel as swept. */
export async function markSwept(db: any, guildId: string, channelId: string): Promise<void> {
	await db
		.prepare(
			"UPDATE voice_chat_cleanup SET swept_at = datetime('now') WHERE guild_id = ? AND channel_id = ?"
		)
		.bind(guildId, channelId)
		.run();
}

/** One more pass done without finishing; returns how many have run. */
export async function bumpSweepTries(db: any, guildId: string, channelId: string): Promise<number> {
	const row = await db
		.prepare(
			'UPDATE voice_chat_cleanup SET sweep_tries = sweep_tries + 1 WHERE guild_id = ? AND channel_id = ? RETURNING sweep_tries'
		)
		.bind(guildId, channelId)
		.first();
	return Number(row?.sweep_tries ?? 1);
}

/** Cleanup channels that have no notice yet and have not used up their tries. */
export async function listUnnoticed(
	db: any,
	maxTries: number,
	limit: number
): Promise<Array<{ guildId: string; channelId: string }>> {
	const { results } = await db
		.prepare(
			'SELECT guild_id, channel_id FROM voice_chat_cleanup WHERE notice_id IS NULL AND notice_tries < ? LIMIT ?'
		)
		.bind(maxTries, limit)
		.all();
	return (results || []).map((r: any) => ({
		guildId: String(r.guild_id),
		channelId: String(r.channel_id),
	}));
}

/** Count a try at posting the notice (so a channel that never takes it is given up on). */
export async function bumpNoticeTries(db: any, guildId: string, channelId: string): Promise<void> {
	await db
		.prepare(
			'UPDATE voice_chat_cleanup SET notice_tries = notice_tries + 1 WHERE guild_id = ? AND channel_id = ?'
		)
		.bind(guildId, channelId)
		.run();
}

/** Remember the notice message. */
export async function setNoticeId(
	db: any,
	guildId: string,
	channelId: string,
	messageId: string
): Promise<void> {
	await db
		.prepare(
			'UPDATE voice_chat_cleanup SET notice_id = ? WHERE guild_id = ? AND channel_id = ?'
		)
		.bind(messageId, guildId, channelId)
		.run();
}

/** The notices of channels that are about to be switched off (everything not in `keep`). */
export async function listNoticesExcept(
	db: any,
	guildId: string,
	keep: string[]
): Promise<Array<{ channelId: string; messageId: string }>> {
	const ids = keep.filter((c) => /^\d{17,20}$/.test(c));
	const marks = ids.map(() => '?').join(',');
	const { results } = await db
		.prepare(
			`SELECT channel_id, notice_id FROM voice_chat_cleanup WHERE guild_id = ? AND notice_id IS NOT NULL${ids.length ? ` AND channel_id NOT IN (${marks})` : ''}`
		)
		.bind(guildId, ...ids)
		.all();
	return (results || []).map((r: any) => ({
		channelId: String(r.channel_id),
		messageId: String(r.notice_id),
	}));
}
