/**
 * Single command API endpoint
 * GET - Get command details
 * PATCH - Update command
 * DELETE - Delete command
 */

import { json } from '@sveltejs/kit';
import { ACTION_TYPES, deleteCommand, getCommand, updateCommand } from '$lib/db/commands.js';
import { syncGuildCommands } from '$lib/discord/commands.js';
import { log } from '$lib/db/logger.js';
import { verifyGuildFeature } from '$lib/server/feature-access.js';
import { setCommandEnabled } from '$lib/server/control-actions.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';

/** @type {import('./$types').RequestHandler} */
export async function GET({ params, cookies, platform }) {
	const { guildId, commandId } = params;
	const accessToken = cookies.get('discord_access_token');

	const auth = await verifyGuildFeature(guildId, accessToken, cookies, platform, 'commands');
	if (!auth.authorized) {
		return json({ error: auth.error }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 500 });
	}

	const command = await getCommand(db, parseInt(commandId), guildId);

	if (!command) {
		return json({ error: 'Command not found' }, { status: 404 });
	}

	return json({ command });
}

/** @type {import('./$types').RequestHandler} */
export async function PATCH({ params, request, cookies, platform }) {
	const { guildId, commandId } = params;
	const accessToken = cookies.get('discord_access_token');

	const auth = await verifyGuildFeature(guildId, accessToken, cookies, platform, 'commands');
	if (!auth.authorized) {
		return json({ error: auth.error }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 500 });
	}

	try {
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return json({ error: 'Request body must be a JSON object' }, { status: 400 });
		}
		const id = parseInt(commandId);

		// Check command exists and belongs to guild
		const existing = await getCommand(db, id, guildId);
		if (!existing) {
			return json({ error: 'Command not found' }, { status: 404 });
		}

		// Built-in commands require superadmin
		if (existing.is_built_in) {
			const userId = cookies.get('discord_user_id');
			if (!checkIsSuperAdmin(userId, platform)) {
				return json(
					{ error: 'Only superadmins can edit built-in commands' },
					{ status: 403 }
				);
			}
		}

		// Handle toggle action
		if (body.action === 'toggle') {
			// Built-in commands were checked for superadmin above.
			const result = await setCommandEnabled(
				db,
				(platform as any)?.env,
				guildId,
				id,
				!!body.enabled,
				{ builtIn: 'global' }
			);
			if (!result.ok) {
				return json({ error: result.error }, { status: result.status });
			}
			return json({ success: true, enabled: body.enabled });
		}

		// Validate action_type if provided
		if (body.action_type && body.action_type !== 'NONE' && !ACTION_TYPES[body.action_type]) {
			return json(
				{ error: `Invalid action_type: ${body.action_type}` },
				{
					status: 400,
				}
			);
		}

		// Validate command name if changed
		if (body.name) {
			const nameRegex = /^[\w-]{1,32}$/;
			if (!nameRegex.test(body.name)) {
				return json(
					{
						error: 'Command name must be 1-32 characters, lowercase, alphanumeric or hyphens',
					},
					{ status: 400 }
				);
			}
		}

		const result = await updateCommand(db, id, body, guildId);

		if (!result.success) {
			return json({ error: result.error }, { status: 400 });
		}

		// Auto-sync to Discord
		await syncGuildCommands(db, guildId, (platform as any)?.env);

		return json({ success: true });
	} catch (error) {
		log.error('Update command error:', error);
		return json({ error: 'Failed to update command' }, { status: 500 });
	}
}

/** @type {import('./$types').RequestHandler} */
export async function DELETE({ params, cookies, platform }) {
	const { guildId, commandId } = params;
	const accessToken = cookies.get('discord_access_token');

	const auth = await verifyGuildFeature(guildId, accessToken, cookies, platform, 'commands');
	if (!auth.authorized) {
		return json({ error: auth.error }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 500 });
	}

	const id = parseInt(commandId);

	// Check command exists and belongs to guild
	const existing = await getCommand(db, id, guildId);
	if (!existing) {
		return json({ error: 'Command not found' }, { status: 404 });
	}

	// Built-in commands cannot be deleted
	if (existing.is_built_in) {
		return json({ error: 'Built-in commands cannot be deleted' }, { status: 403 });
	}

	const result = await deleteCommand(db, id, guildId);

	if (!result.success) {
		return json({ error: result.error }, { status: 500 });
	}

	// Auto-sync to Discord (the bulk PUT will remove the deleted command)
	await syncGuildCommands(db, guildId, (platform as any)?.env);

	return json({ success: true });
}
