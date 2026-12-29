/**
 * Integration Roles API
 *
 * POST /api/v1/integrations/roles
 *
 * Called by an external integration to give members of its **official guild** a
 * role. SpaceBot makes the role on first use; see $lib/integrations/roles.
 *
 * Auth: Bearer <integration_token> (sbi_...)
 */

import { json } from '@sveltejs/kit';
import { authenticateIntegration } from '$lib/integrations/auth.js';
import { applyIntegrationRole, parseRoleRequest } from '$lib/integrations/roles.js';
import { getGuildsWithIntegration, getIntegrationById } from '$lib/db/integrations.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { log } from '$lib/db/logger.js';

/** @type {import('./$types').RequestHandler} */
export async function POST({ request, platform }) {
	const auth = await authenticateIntegration(request, platform);
	if (!auth.authenticated) {
		return json({ error: auth.error }, { status: auth.status });
	}

	const wanted = parseRoleRequest(await request.json().catch(() => null));
	if ('error' in wanted) return json({ error: wanted.error }, { status: 400 });

	const env = (platform as any)?.env;
	const db = env?.DB;
	const botToken = env?.DISCORD_BOT_TOKEN;
	if (!db || !botToken) return json({ error: 'Service unavailable' }, { status: 503 });

	const integration = await getIntegrationById(db, auth.integrationId);
	const guildId = integration?.official_guild_id;
	if (!guildId || !(await getGuildsWithIntegration(db, integration.id)).includes(guildId)) {
		return json(
			{ error: 'This integration has no official guild where it is enabled' },
			{ status: 409 }
		);
	}

	try {
		const result = await applyIntegrationRole(
			{
				db,
				discord: createDiscordRestClient(botToken),
				integrationId: integration.id,
				guildId,
				label: integration.name,
			},
			wanted
		);
		return json({ success: true, ...result });
	} catch (err: any) {
		log.error(
			`[IntegrationRoles] ${auth.slug} ${wanted.role.key} in ${guildId}: ${err?.status ?? ''} ${err?.message}`
		);
		return json(
			{
				error:
					err?.status === 403
						? 'SpaceBot may not do this: it needs Manage Roles, and its own role above this one'
						: 'Discord did not accept the change. Try again.',
			},
			{ status: 502 }
		);
	}
}
