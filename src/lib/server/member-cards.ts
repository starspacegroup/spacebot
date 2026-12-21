import { getRolesFromCache } from '$lib/db/guild-cache.js';

/** D1 allows about 100 bound values per query. */
const CHUNK = 80;

export type MemberCard = {
	id: string;
	/** Their picture now: the server one if they set it, else their own. A hash or a URL. */
	avatar: string | null;
	/** What the server calls them now: nickname, then global name, then username. */
	name: string;
	username: string | null;
	global_name: string | null;
	nickname: string | null;
	joined_at: string | null;
	boosting_since: string | null;
	owner: boolean;
	roles: { name: string; color: string | null }[];
	/** Warnings on record. Added by the /members endpoint, not by buildCard. */
	warnings?: { count: number; recent: { reason: string; at: string; by: string | null }[] };
};

/** The server's own record of each member, by user id. Empty when the cache has none. */
export async function cachedMembers(db: any, guildId: string, ids: string[]) {
	const found = new Map<string, any>();
	try {
		for (let i = 0; i < ids.length; i += CHUNK) {
			const part = ids.slice(i, i + CHUNK);
			const res = await db
				.prepare(
					`SELECT user_id, username, global_name, nickname, avatar, guild_avatar, joined_at, premium_since, is_owner, roles
					 FROM guild_members_cache WHERE guild_id = ? AND user_id IN (${part.map(() => '?').join(',')})`
				)
				.bind(guildId, ...part)
				.all();
			for (const row of res.results || []) found.set(String(row.user_id), row);
		}
	} catch {
		// No cache yet: callers fall back to the names they already have.
	}
	return found;
}

export async function roleMap(db: any, guildId: string) {
	const list = await getRolesFromCache(db, guildId);
	return new Map<string, any>(list.map((r: any) => [String(r.role_id), r]));
}

/** One member's card, or null when the cache does not know them. */
/** The picture a member has right now, from the member cache. */
export function currentAvatar(guildId: string, userId: string, row: any): string | null {
	if (row?.guild_avatar) {
		const ext = String(row.guild_avatar).startsWith('a_') ? 'gif' : 'png';
		return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${row.guild_avatar}.${ext}?size=128`;
	}
	return row?.avatar ?? null;
}

export function buildCard(
	id: string,
	row: any,
	roles: Map<string, any>,
	guildId = ''
): MemberCard | null {
	if (!row) return null;
	let roleIds: string[] = [];
	try {
		roleIds = JSON.parse(row.roles || '[]');
	} catch {
		// A bad roles value is shown as no roles.
	}
	return {
		id,
		avatar: currentAvatar(guildId, id, row),
		name: row.nickname || row.global_name || row.username,
		username: row.username ?? null,
		global_name: row.global_name ?? null,
		nickname: row.nickname ?? null,
		joined_at: row.joined_at ?? null,
		boosting_since: row.premium_since ?? null,
		owner: Boolean(row.is_owner),
		roles: roleIds
			.map((rid) => roles.get(String(rid)))
			.filter((role) => role && role.name !== '@everyone')
			.sort((a, b) => b.position - a.position)
			.map((role) => ({
				name: role.name as string,
				color: role.color ? `#${Number(role.color).toString(16).padStart(6, '0')}` : null,
			})),
	};
}
