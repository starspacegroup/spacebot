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

/** Make the set of cleanup channels exactly `channelIds` (the owner's form submits them all). */
export async function replaceCleanupChannels(
	db: any,
	guildId: string,
	channelIds: string[],
	userId: string
): Promise<void> {
	const ids = [...new Set(channelIds.filter((c) => /^\d{17,20}$/.test(c)))].slice(0, 50);
	const statements = [
		db.prepare('DELETE FROM voice_chat_cleanup WHERE guild_id = ?').bind(guildId),
		...ids.map((id) =>
			db
				.prepare(
					'INSERT INTO voice_chat_cleanup (guild_id, channel_id, enabled_by) VALUES (?, ?, ?)'
				)
				.bind(guildId, id, userId || null)
		),
	];
	await db.batch(statements);
}
