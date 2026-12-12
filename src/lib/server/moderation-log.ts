/**
 * Keeping one log entry per ban or unban.
 *
 * When SpaceBot bans someone for a moderator (the dashboard, a /ban command), Discord tells the
 * gateway about it, and the gateway logs a ban with the bot as the actor. The dashboard has
 * already logged the same ban with the moderator's name. Only the dashboard's row says who
 * did it, so the bot's copy is the one to drop, whichever arrives first.
 *
 * Kicks and timeouts have no gateway entry, so they need none of this.
 */

type Db = any;

export const GATEWAY_LOGGED = new Set(['MEMBER_BAN', 'MEMBER_UNBAN']);

/** How long after the dashboard's action a gateway entry still counts as the same one. */
const WINDOW = '-2 minutes';
const FROM_DASHBOARD = `%"source":"dashboard"%`;

/**
 * The dashboard's own entry for this ban or unban, if it made one a moment ago. The gateway's
 * copy is not stored again; it carries on (to the server's log channel) under this person's name.
 */
export async function findDashboardEntry(
	db: Db,
	e: { guild_id: string; event_type: string; target_id?: string | null }
): Promise<{ actor_id: string | null; actor_name: string | null } | null> {
	if (!GATEWAY_LOGGED.has(e.event_type) || !e.target_id) return null;
	try {
		const row = await db
			.prepare(
				`SELECT actor_id, actor_name FROM event_logs
				 WHERE guild_id = ? AND event_type = ? AND target_id = ?
				   AND details LIKE ? AND created_at >= datetime('now', ?)
				 ORDER BY id DESC LIMIT 1`
			)
			.bind(e.guild_id, e.event_type, e.target_id, FROM_DASHBOARD, WINDOW)
			.first();
		return row ? { actor_id: row.actor_id ?? null, actor_name: row.actor_name ?? null } : null;
	} catch {
		return null;
	}
}

/**
 * After the dashboard logs a ban or unban: remove the gateway's copy if it got there first.
 * Only the bot's own entry goes (the bot is the actor), never a person's.
 */
export async function dropGatewayDuplicate(
	db: Db,
	guildId: string,
	eventType: string,
	targetId: string,
	botId?: string | null
): Promise<void> {
	if (!GATEWAY_LOGGED.has(eventType)) return;
	try {
		await db
			.prepare(
				`DELETE FROM event_logs
				 WHERE guild_id = ? AND event_type = ? AND target_id = ?
				   AND created_at >= datetime('now', ?)
				   AND COALESCE(actor_is_bot, 0) = 1
				   AND (? IS NULL OR actor_id = ?)
				   AND (details IS NULL OR details NOT LIKE ?)`
			)
			.bind(
				guildId,
				eventType,
				targetId,
				WINDOW,
				botId ?? null,
				botId ?? null,
				FROM_DASHBOARD
			)
			.run();
	} catch {
		// A leftover duplicate is untidy, not wrong.
	}
}

/** Discord's audit log names the bot; this puts the person who asked in the reason. */
export function attributeReason(reason: string, byName: string | null | undefined): string {
	const who = byName ? `by ${byName} via the SpaceBot dashboard` : 'via the SpaceBot dashboard';
	const base = reason.trim();
	// Discord keeps 512 characters; the attribution is the part that must survive.
	const suffix = `(${who})`;
	return base ? `${base.slice(0, 512 - suffix.length - 1)} ${suffix}` : suffix;
}
