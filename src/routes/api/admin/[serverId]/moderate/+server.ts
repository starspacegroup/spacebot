import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { isSameOriginRequest } from '$lib/server/csrf.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { logEvent } from '$lib/db/logger.js';
import { GATEWAY_LOGGED, dropGatewayDuplicate } from '$lib/server/moderation-log.js';
import { addWarning } from '$lib/db/warnings.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { cachedMembers } from '$lib/server/member-cards.js';
import { loadGateFacts, mayModerate } from '$lib/server/moderation-gate.js';
import {
	explainDiscordError,
	performModeration,
	validateModeration,
} from '$lib/server/moderation.js';

const MAX_PER_MINUTE = 20;

/** How many moderation events this person has logged in the last minute. */
async function recentActions(db: any, guildId: string, actorId: string): Promise<number> {
	try {
		const row = await db
			.prepare(
				`SELECT COUNT(*) AS n FROM event_logs
				 WHERE guild_id = ? AND actor_id = ? AND event_category = 'moderation'
				   AND created_at >= datetime('now', '-1 minute')`
			)
			.bind(guildId, actorId)
			.first();
		return Number(row?.n) || 0;
	} catch {
		return 0;
	}
}

/** From the member cache: the display cookies are set by the browser and could say anything. */
async function moderatorName(db: any, guildId: string, userId: string): Promise<string | null> {
	if (!db) return null;
	const row = (await cachedMembers(db, guildId, [userId])).get(userId);
	return row?.nickname || row?.global_name || row?.username || null;
}

const EVENT = {
	warn: 'MEMBER_WARN',
	timeout: 'MEMBER_TIMEOUT',
	untimeout: 'MEMBER_TIMEOUT',
	kick: 'MEMBER_KICK',
	ban: 'MEMBER_BAN',
	unban: 'MEMBER_UNBAN',
} as const;

/** A server admin acts on a member from the dashboard. Every action is written to the logs. */
export async function POST(event) {
	const { params, cookies, platform, request } = event;
	const { serverId } = params;
	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}
	if (!isSameOriginRequest(event as any)) {
		return json({ error: 'Cross-origin request rejected' }, { status: 403 });
	}

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const env = (platform as any)?.env;
	const botToken = env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
	if (!botToken) return json({ error: 'The bot is not configured' }, { status: 503 });

	const body = await request.json().catch(() => null);
	const moderatorId = cookies.get('discord_user_id') as string;
	const checked = validateModeration(body, moderatorId);
	if (!('value' in checked)) return json({ error: checked.error }, { status: 400 });
	const req = checked.value;

	const db = env?.DB;
	if (db && (await recentActions(db, serverId, moderatorId)) >= MAX_PER_MINUTE) {
		return json({ error: 'That is a lot of actions at once. Wait a minute.' }, { status: 429 });
	}

	const rest = createDiscordRestClient(botToken);
	const byName = await moderatorName(db, serverId, moderatorId);
	try {
		// The bot acts with its own role, so the person asking must be allowed to do this
		// themselves: they need the matching Discord permission and must outrank the member.
		const facts = await loadGateFacts(rest, serverId, moderatorId, req.userId);
		const allowed = mayModerate({
			action: req.action,
			bypass: checkIsSuperAdmin(moderatorId, platform),
			moderatorId,
			targetId: req.userId,
			guildId: serverId,
			...facts,
		});
		if (!allowed.ok) {
			return json({ error: (allowed as { error: string }).error }, { status: 403 });
		}
		await performModeration(rest, serverId, req, byName);
		if (req.action === 'warn') {
			const saved = await addWarning(db, {
				guild_id: serverId,
				user_id: req.userId,
				moderator_id: moderatorId,
				moderator_name: byName,
				reason: req.reason,
				source: 'dashboard',
			});
			if (!saved.success) return json({ error: saved.error }, { status: 500 });
		}
	} catch (error) {
		const { status, message } = explainDiscordError(error);
		return json({ error: message }, { status });
	}

	await logEvent(db, {
		guild_id: serverId,
		event_type: EVENT[req.action],
		event_category: 'moderation',
		actor_id: moderatorId,
		actor_name: byName,
		target_id: req.userId,
		details: {
			source: 'dashboard',
			action: req.action,
			reason: req.reason || null,
			minutes: req.action === 'timeout' ? req.minutes : undefined,
			delete_days: req.action === 'ban' ? req.deleteDays : undefined,
		},
	});

	// Discord also tells the gateway about a ban or unban, which logs it with the bot as the
	// actor. This entry has the person, so the bot's copy goes.
	if (db && GATEWAY_LOGGED.has(EVENT[req.action])) {
		await dropGatewayDuplicate(
			db,
			serverId,
			EVENT[req.action],
			req.userId,
			env?.DISCORD_CLIENT_ID
		);
	}

	return json({ ok: true });
}
