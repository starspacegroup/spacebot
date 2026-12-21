/**
 * Automations API endpoint
 * GET - List automations for a guild
 * POST - Create a new automation
 */

import { json } from '@sveltejs/kit';
import {
	ACTION_TYPES,
	createAutomation,
	FILTER_TYPES,
	getAutomations,
	TEMPLATE_VARIABLES,
} from '$lib/db/automations.js';
import { EVENT_CATEGORIES, EVENT_TYPES, log } from '$lib/db/logger.js';
import { verifyGuildFeature } from '$lib/server/feature-access.js';
import { intParam } from '$lib/server/query-params.js';
import { checkPlanLimit } from '$lib/db/server-plans.js';

/** @type {import('./$types').RequestHandler} */
export async function GET({ params, url, cookies, platform }) {
	const { guildId } = params;
	const accessToken = cookies.get('discord_access_token');

	const auth = await verifyGuildFeature(guildId, accessToken, cookies, platform, 'automations');
	if (!auth.authorized) {
		return json({ error: auth.error }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 500 });
	}

	const limit = intParam(url, 'limit', 50, 1, 500);
	const offset = intParam(url, 'offset', 0, 0);
	const eventType = url.searchParams.get('eventType') || undefined;
	const enabled = url.searchParams.get('enabled');

	const { automations, total } = await getAutomations(db, guildId, {
		limit,
		offset,
		eventType,
		enabled: enabled !== null ? enabled === 'true' : undefined,
	});

	return json({
		automations,
		total,
		pagination: {
			limit,
			offset,
			hasMore: offset + automations.length < total,
		},
		// Include metadata for UI
		meta: {
			actionTypes: ACTION_TYPES,
			filterTypes: FILTER_TYPES,
			eventTypes: EVENT_TYPES,
			eventCategories: EVENT_CATEGORIES,
			templateVariables: TEMPLATE_VARIABLES,
		},
	});
}

/** @type {import('./$types').RequestHandler} */
export async function POST({ params, request, cookies, platform }) {
	const { guildId } = params;
	const accessToken = cookies.get('discord_access_token');

	const auth = await verifyGuildFeature(guildId, accessToken, cookies, platform, 'automations');
	if (!auth.authorized) {
		return json({ error: auth.error }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 500 });
	}

	try {
		const parsed = await request.json().catch(() => null);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return json({ error: 'Request body must be a JSON object' }, { status: 400 });
		}
		const body = parsed;

		// Support both trigger_event (single) and trigger_events (array)
		const allTriggers = body.trigger_events || (body.trigger_event ? [body.trigger_event] : []);

		// Validate required fields
		if (!body.name || allTriggers.length === 0 || !body.action_type || !body.action_config) {
			return json(
				{
					error: 'Missing required fields: name, trigger_event (or trigger_events), action_type, action_config',
				},
				{ status: 400 }
			);
		}

		// Validate all trigger_events exist
		for (const trigger of allTriggers) {
			if (!EVENT_TYPES[trigger]) {
				return json(
					{ error: `Invalid trigger_event: ${trigger}` },
					{
						status: 400,
					}
				);
			}
		}

		// Validate action_type exists
		if (!ACTION_TYPES[body.action_type]) {
			return json(
				{ error: `Invalid action_type: ${body.action_type}` },
				{
					status: 400,
				}
			);
		}

		// Get user ID from Discord
		let userId = null;
		try {
			const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
				headers: { Authorization: `Bearer ${accessToken}` },
			});
			if (userResponse.ok) {
				const user = await userResponse.json();
				userId = user.id;
			}
		} catch {
			// Continue without user ID
		}

		const result = await createAutomation(db, {
			guild_id: guildId,
			name: body.name,
			description: body.description,
			enabled: body.enabled !== false,
			trigger_event: body.trigger_event,
			trigger_events: body.trigger_events || (body.trigger_event ? [body.trigger_event] : []),
			trigger_filters: body.trigger_filters || null,
			action_type: body.action_type,
			action_config: body.action_config,
			created_by: userId,
		});

		// If the automation was requested as enabled, check plan limits
		// and disable if over quota
		if (body.enabled !== false && result.success) {
			try {
				const activeResult = await getAutomations(db, guildId, {
					enabled: true,
					limit: 1000,
				});
				const activeCount = activeResult.automations?.length || 0;
				// activeCount already includes the newly created one since it was created as enabled
				// We check if it exceeds the limit (> limit, not >= limit)
				const planCheck = await checkPlanLimit(db, guildId, 'automations', activeCount - 1);
				if (!planCheck.allowed) {
					// Disable the newly created automation via a quick update
					await db
						.prepare('UPDATE automations SET enabled = 0 WHERE id = ?')
						.bind(result.id)
						.run();
					return json(
						{
							success: true,
							id: result.id,
							disabled_by_quota: true,
							message: `Created but disabled — active automation safety limit reached (${planCheck.limit})`,
						},
						{ status: 201 }
					);
				}
			} catch (quotaErr) {
				log.warn('[API] Plan limit check failed for automation:', quotaErr);
			}
		}

		if (!result.success) {
			return json({ error: result.error }, { status: 500 });
		}

		return json({ success: true, id: result.id }, { status: 201 });
	} catch (error) {
		log.error('Create automation error:', error);
		return json({ error: 'Failed to create automation' }, { status: 500 });
	}
}
