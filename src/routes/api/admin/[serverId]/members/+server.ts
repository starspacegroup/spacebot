import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { buildCard, cachedMembers, roleMap } from '$lib/server/member-cards.js';

const MAX_IDS = 100;

/**
 * Current server details for the members named in `?ids=a,b,c`: nickname, roles, join
 * date. Anyone the cache does not know is left out; the page keeps the name it had.
 */
export async function GET({ params, cookies, platform, url }) {
	const { serverId } = params;
	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database not available' }, { status: 503 });

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const ids = [
		...new Set(
			(url.searchParams.get('ids') || '').split(',').filter((id) => /^\d{17,20}$/.test(id))
		),
	].slice(0, MAX_IDS);
	if (!ids.length) return json({ members: {} });

	const [rows, roles] = await Promise.all([
		cachedMembers(db, serverId, ids),
		roleMap(db, serverId),
	]);
	const members: Record<string, unknown> = {};
	for (const id of ids) {
		const card = buildCard(id, rows.get(id), roles, serverId);
		if (card) members[id] = card;
	}
	return json({ members }, { headers: { 'cache-control': 'private, max-age=60' } });
}
