/**
 * Superadmin Servers API
 *
 * GET  /api/superadmin/servers       - List all servers with their limits
 * POST /api/superadmin/servers       - Set a server's limit overrides
 *
 * There are no plans or prices: every server has the same ceilings (CEILINGS), and a superadmin
 * may override them per server.
 *
 * Superadmin access only.
 */

import { json } from '@sveltejs/kit';
import {
	getAllServerPlans,
	upsertServerPlan,
	getServerPlan,
	resolveLimits,
	CEILINGS,
} from '$lib/db/server-plans.js';
import { getAllGuildMetadata } from '$lib/db/guild-metadata.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';

/** @type {import('./$types').RequestHandler} */
export async function GET({ cookies, platform }) {
	const userId = cookies.get('discord_user_id');
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	// Fetch guild metadata and plans in parallel
	const [allMetadata, allPlans] = await Promise.all([
		getAllGuildMetadata(db),
		getAllServerPlans(db),
	]);

	// Build a map of plans by guild_id
	const planMap = new Map(allPlans.map((p) => [p.guild_id, p]));

	// Merge servers with their plans
	const servers = allMetadata.map((guild) => ({
		...guild,
		plan: resolveLimits(planMap.get(guild.guild_id) || null, guild.guild_id),
	}));

	return json({ servers, ceilings: CEILINGS });
}

/** @type {import('./$types').RequestHandler} */
export async function POST({ cookies, platform, request }) {
	const userId = cookies.get('discord_user_id');
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') {
		return json({ error: 'Request body must be a JSON object' }, { status: 400 });
	}
	if (!body.guild_id) {
		return json({ error: 'guild_id is required' }, { status: 400 });
	}

	const result = await upsertServerPlan(db, body.guild_id, body);
	if (!result.success) {
		return json({ error: result.error }, { status: 500 });
	}

	const plan = await getServerPlan(db, body.guild_id);
	return json({ success: true, plan });
}
