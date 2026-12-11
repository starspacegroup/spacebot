import { json } from '@sveltejs/kit';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { filterAdminGuilds, getBotGuildIds, getUserGuilds } from '$lib/discord/guilds.js';
import { getTopVoiceUsers } from '$lib/db/statistics.js';
import { getRolesFromCache } from '$lib/db/guild-cache.js';

/** D1 allows about 100 bound values per query. */
const CHUNK = 80;

/** The server's own record of each member (nickname, roles, join date), by user id. */
async function cachedMembers(db: any, guildId: string, ids: string[]) {
	const found = new Map<string, any>();
	try {
		for (let i = 0; i < ids.length; i += CHUNK) {
			const part = ids.slice(i, i + CHUNK);
			const res = await db
				.prepare(
					`SELECT user_id, username, global_name, nickname, guild_avatar, joined_at, premium_since, is_owner, roles
					 FROM guild_members_cache WHERE guild_id = ? AND user_id IN (${part.map(() => '?').join(',')})`
				)
				.bind(guildId, ...part)
				.all();
			for (const row of res.results || []) found.set(String(row.user_id), row);
		}
	} catch {
		// No cache yet: the list still works with the names from the voice log.
	}
	return found;
}

const PERIODS = new Set(['24h', '1d', '7d', '30d', '90d']);
/** More than any server has in a month; the roster is the whole list, not a top ten. */
const MAX_MEMBERS = 500;

/** Everyone who spent time in voice during the range, most time first. */
export async function GET({ params, cookies, platform, url }) {
	const { serverId } = params;
	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database not available' }, { status: 503 });

	const userId = cookies.get('discord_user_id');
	const accessToken = cookies.get('discord_access_token');
	if (!userId || !accessToken) return json({ error: 'Unauthorized' }, { status: 401 });

	if (!checkIsSuperAdmin(userId, platform)) {
		const botToken = (platform as any)?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
		const [userGuilds, botGuildIds] = await Promise.all([
			getUserGuilds(accessToken, cookies),
			getBotGuildIds(botToken, cookies),
		]);
		const hasAccess =
			filterAdminGuilds(userGuilds).some((guild) => guild.id === serverId) &&
			botGuildIds.has(serverId);
		if (!hasAccess) return json({ error: 'Forbidden' }, { status: 403 });
	}

	const asked = url.searchParams.get('period') || '30d';
	const period = PERIODS.has(asked) ? asked : '30d';
	const rows = await getTopVoiceUsers(db, serverId, MAX_MEMBERS, period);

	const cache = await cachedMembers(
		db,
		serverId,
		rows.map((r: any) => String(r.actor_id))
	);
	const roleList = await getRolesFromCache(db, serverId);
	const roleById = new Map<string, any>(roleList.map((r: any) => [String(r.role_id), r]));

	return json(
		{
			period,
			members: rows.map((r: any) => {
				const id = String(r.actor_id);
				const c = cache.get(id);
				let roleIds: string[] = [];
				try {
					roleIds = JSON.parse(c?.roles || '[]');
				} catch {
					// A bad roles value is shown as no roles.
				}
				const roles = roleIds
					.map((rid) => roleById.get(String(rid)))
					.filter((role) => role && role.name !== '@everyone')
					.sort((a, b) => b.position - a.position)
					.map((role) => ({
						name: role.name as string,
						color: role.color
							? `#${Number(role.color).toString(16).padStart(6, '0')}`
							: null,
					}));
				return {
					id,
					name: c?.nickname || c?.global_name || r.actor_name,
					username: c?.username ?? null,
					global_name: c?.global_name ?? null,
					nickname: c?.nickname ?? null,
					joined_at: c?.joined_at ?? null,
					boosting_since: c?.premium_since ?? null,
					owner: Boolean(c?.is_owner),
					roles,
					avatar: r.actor_avatar ?? null,
					discriminator: r.actor_discriminator ?? '0',
					bot: Boolean(r.actor_is_bot),
					seconds: Number(r.total_seconds) || 0,
					last_active: r.last_active ?? null,
				};
			}),
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
}
