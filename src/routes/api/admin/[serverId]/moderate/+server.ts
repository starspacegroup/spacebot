import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { isSameOriginRequest } from '$lib/server/csrf.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { logEvent } from '$lib/db/logger.js';
import {
	explainDiscordError,
	performModeration,
	validateModeration,
} from '$lib/server/moderation.js';

const EVENT = {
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

	try {
		await performModeration(createDiscordRestClient(botToken), serverId, req);
	} catch (error) {
		const { status, message } = explainDiscordError(error);
		return json({ error: message }, { status });
	}

	await logEvent(env?.DB, {
		guild_id: serverId,
		event_type: EVENT[req.action],
		event_category: 'moderation',
		actor_id: moderatorId,
		actor_name: cookies.get('discord_username') || null,
		actor_avatar: cookies.get('discord_avatar') || null,
		actor_discriminator: cookies.get('discord_discriminator') || '0',
		target_id: req.userId,
		details: {
			source: 'dashboard',
			action: req.action,
			reason: req.reason || null,
			minutes: req.action === 'timeout' ? req.minutes : undefined,
			delete_days: req.action === 'ban' ? req.deleteDays : undefined,
		},
	});

	return json({ ok: true });
}
