import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { explainDiscordError } from '$lib/server/moderation.js';

/** Who is banned from this server right now, with the reason Discord has on record. */
export async function GET({ params, cookies, platform }) {
	const { serverId } = params;
	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}
	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const botToken = (platform as any)?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
	if (!botToken) return json({ error: 'The bot is not configured' }, { status: 503 });

	try {
		const rows = await createDiscordRestClient(botToken).bans.list(serverId);
		return json(
			{
				bans: (rows as any[]).map((b) => ({
					id: String(b.user?.id),
					name: b.user?.global_name || b.user?.username || 'Unknown',
					username: b.user?.username ?? null,
					avatar: b.user?.avatar ?? null,
					discriminator: b.user?.discriminator ?? '0',
					reason: b.reason ?? null,
				})),
			},
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (error) {
		const { status, message } = explainDiscordError(error);
		return json({ error: message }, { status });
	}
}
