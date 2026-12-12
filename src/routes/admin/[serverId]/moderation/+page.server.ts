import { redirect } from '@sveltejs/kit';
import { recentWarnings } from '$lib/db/warnings.js';
import { cachedMembers } from '$lib/server/member-cards.js';

/** Bans and recent warnings for one server. Admins of the server only, like the API behind it. */
export async function load({ platform, parent, params }) {
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	const parentData = await parent();
	if (
		!parentData.isSuperAdmin &&
		!parentData.adminGuilds?.some((g: any) => g.id === params.serverId)
	) {
		throw redirect(302, '/admin');
	}
	const db = (platform as any)?.env?.DB;
	const warnings = db ? await recentWarnings(db, params.serverId, 50) : [];
	const names = db
		? await cachedMembers(db, params.serverId, [...new Set(warnings.map((w) => w.user_id))])
		: new Map();
	return {
		serverId: params.serverId,
		warnings: warnings.map((w) => {
			const m = names.get(w.user_id);
			return {
				id: w.id,
				user_id: w.user_id,
				name: m?.nickname || m?.global_name || m?.username || w.user_id,
				reason: w.reason,
				by: w.moderator_name,
				source: w.source,
				at: w.created_at,
			};
		}),
	};
}
