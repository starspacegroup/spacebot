import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { buildCard, cachedMembers, roleMap } from '$lib/server/member-cards.js';
import { getTopVoiceUsers } from '$lib/db/statistics.js';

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

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const asked = url.searchParams.get('period') || '30d';
	const period = PERIODS.has(asked) ? asked : '30d';
	const rows = await getTopVoiceUsers(db, serverId, MAX_MEMBERS, period);

	const [cache, roles] = await Promise.all([
		cachedMembers(
			db,
			serverId,
			rows.map((r: any) => String(r.actor_id))
		),
		roleMap(db, serverId),
	]);

	return json(
		{
			period,
			members: rows.map((r: any) => {
				const id = String(r.actor_id);
				const card = buildCard(id, cache.get(id), roles, serverId);
				return {
					...(card ?? {}),
					id,
					name: card?.name || r.actor_name,
					// Their picture now, not the one an old event happened to carry.
					avatar: card?.avatar ?? r.actor_avatar ?? null,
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
