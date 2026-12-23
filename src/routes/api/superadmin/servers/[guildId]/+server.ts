/**
 * Superadmin Single Server API
 *
 * GET    /api/superadmin/servers/[guildId] - Get server details + plan
 * PATCH  /api/superadmin/servers/[guildId] - Set this server's limit overrides
 * DELETE /api/superadmin/servers/[guildId] - Remove the overrides (back to the ceilings)
 *
 * No plan or price is involved; the audit entry records which limits changed.
 *
 * Superadmin access only.
 */

import { json } from '@sveltejs/kit';
import {
	getServerPlan,
	upsertServerPlan,
	deleteServerPlan,
	LIMIT_KEYS,
} from '$lib/db/server-plans.js';
import { getGuildMetadata } from '$lib/db/guild-metadata.js';
import { addBillingEvent, BILLING_EVENT_TYPES } from '$lib/db/billing-history.js';
import { getUser } from '$lib/db/users.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';

/** @type {import('./$types').RequestHandler} */
export async function GET({ cookies, platform, params }) {
	const userId = cookies.get('discord_user_id');
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	const [metadata, plan] = await Promise.all([
		getGuildMetadata(db, params.guildId),
		getServerPlan(db, params.guildId),
	]);

	return json({ server: metadata, plan });
}

/** @type {import('./$types').RequestHandler} */
export async function PATCH({ cookies, platform, params, request }) {
	const userId = cookies.get('discord_user_id');
	const actorAvatar = cookies.get('discord_avatar') || null;
	const actorDiscriminator = cookies.get('discord_discriminator') || '0';
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'Request body must be a JSON object' }, { status: 400 });
	}

	// Get the current plan before the change for audit trail
	const planBefore = await getServerPlan(db, params.guildId);
	const result = await upsertServerPlan(db, params.guildId, body);

	if (!result.success) {
		return json({ error: result.error }, { status: 500 });
	}

	const plan = await getServerPlan(db, params.guildId);

	// Log admin plan change to billing history
	const adminUser = await getUser(db, userId).catch(() => null);
	const changes = [];
	for (const key of LIMIT_KEYS) {
		if (planBefore[key] !== plan[key])
			changes.push(`${key}: ${planBefore[key] ?? '∞'} → ${plan[key] ?? '∞'}`);
	}

	await addBillingEvent(db, {
		guild_id: params.guildId,
		event_type: BILLING_EVENT_TYPES.ADMIN_EDIT,
		description: 'Limit overrides updated by admin',
		details: { changes, plan_before: planBefore, plan_after: plan },
		actor_id: userId,
		actor_name: adminUser?.global_name || adminUser?.username || userId,
		actor_avatar: actorAvatar,
		actor_discriminator: actorDiscriminator,
		plan_before: planBefore.plan,
		plan_after: plan.plan,
	});

	return json({ success: true, plan });
}

/** @type {import('./$types').RequestHandler} */
export async function DELETE({ cookies, platform, params }) {
	const userId = cookies.get('discord_user_id');
	const actorAvatar = cookies.get('discord_avatar') || null;
	const actorDiscriminator = cookies.get('discord_discriminator') || '0';
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	// Get current plan before deletion for audit trail
	const planBefore = await getServerPlan(db, params.guildId);

	const result = await deleteServerPlan(db, params.guildId);
	if (!result.success) {
		return json({ error: result.error }, { status: 500 });
	}

	// Log the plan reset
	const adminUser = await getUser(db, userId).catch(() => null);
	await addBillingEvent(db, {
		guild_id: params.guildId,
		event_type: BILLING_EVENT_TYPES.PLAN_RESET,
		description: 'Limit overrides removed by admin (back to the ceilings)',
		details: { plan_before: planBefore },
		actor_id: userId,
		actor_name: adminUser?.global_name || adminUser?.username || userId,
		actor_avatar: actorAvatar,
		actor_discriminator: actorDiscriminator,
		plan_before: planBefore.plan,
		plan_after: 'free',
	});

	return json({ success: true });
}
