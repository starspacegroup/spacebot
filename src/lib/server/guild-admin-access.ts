import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { filterAdminGuilds, getBotGuildIds, getUserGuilds } from '$lib/discord/guilds.js';

/**
 * Who may read this server's admin data. Returns an HTTP status to refuse with, or null
 * when the caller may go ahead. Superadmins pass; everyone else must be an admin of the
 * server and the bot must be in it.
 */
export async function refuseUnlessGuildAdmin(
	serverId: string,
	cookies: any,
	platform: any
): Promise<{ status: number; error: string } | null> {
	const userId = cookies.get('discord_user_id');
	const accessToken = cookies.get('discord_access_token');
	if (!userId || !accessToken) return { status: 401, error: 'Unauthorized' };
	if (checkIsSuperAdmin(userId, platform)) return null;

	const botToken = platform?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
	const [userGuilds, botGuildIds] = await Promise.all([
		getUserGuilds(accessToken, cookies),
		getBotGuildIds(botToken, cookies),
	]);
	const ok =
		filterAdminGuilds(userGuilds).some((guild) => guild.id === serverId) &&
		botGuildIds.has(serverId);
	return ok ? null : { status: 403, error: 'Forbidden' };
}
