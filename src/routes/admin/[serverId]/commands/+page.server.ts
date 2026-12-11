import { mayUseFeature } from '$lib/server/feature-access.js';
import { fail, redirect } from '@sveltejs/kit';
import {
	ACTION_TYPES,
	COMMAND_TEMPLATE_VARIABLES,
	COMMON_OPTION_TYPES,
	deleteCommand,
	getBuiltInCommandsForGuild,
	getCommandLogs,
	getGuildCommands,
	OPTION_TYPES,
	RESPONSE_TYPES,
} from '$lib/db/commands.js';
import {
	getCommandSyncStatus,
	syncGuildCommands,
	syncGuildCommandsNow,
} from '$lib/discord/commands.js';
import { log } from '$lib/db/logger.js';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import { installModerationPack } from '$lib/discord/moderation-pack.js';
import { setCommandEnabled } from '$lib/server/control-actions.js';

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent, params }) {
	// Validate that serverId is a Discord snowflake (numeric string, 17-20 digits)
	if (!/^\d{17,20}$/.test(params.serverId)) {
		throw redirect(302, '/admin');
	}

	const parentData = await parent();
	const guildId = params.serverId;

	// Require admin access - check that user has access to this guild
	if (
		!parentData.adminGuilds?.some((g) => g.id === guildId) &&
		!parentData.isSuperAdmin &&
		!(await mayUseFeature({ guildId, cookies, platform }, 'commands'))
	) {
		throw redirect(302, '/admin');
	}

	const db = (platform as any)?.env?.DB;

	let commands = [];
	let builtInCmds = [];
	let recentLogs = [];
	let commandSync = null;

	if (db) {
		try {
			commands = await getGuildCommands(db, guildId);
			builtInCmds = await getBuiltInCommandsForGuild(db, guildId);

			// Get recent command logs
			const logsResult = await getCommandLogs(db, guildId, { limit: 10 });
			recentLogs = logsResult;
			commandSync = await getCommandSyncStatus(db, guildId);
		} catch (error) {
			log.error('Failed to fetch commands:', error);
		}
	}

	return {
		commands,
		builtInCommands: builtInCmds,
		isSuperAdmin: parentData.isSuperAdmin || false,
		total: commands.length,
		recentLogs,
		commandSync,
		// Meta info for the UI
		actionTypes: ACTION_TYPES,
		optionTypes: OPTION_TYPES,
		commonOptionTypes: COMMON_OPTION_TYPES,
		responseTypes: RESPONSE_TYPES,
		templateVariables: COMMAND_TEMPLATE_VARIABLES,
	};
}

/**
 * Actions run without the page's load, so the load's access check does not cover them.
 * Same rule as the page: an admin of this server, or a member whose role grants Commands.
 */
async function denied({ params, cookies, platform }: any) {
	if (!/^\d{17,20}$/.test(params.serverId || '')) return fail(400, { error: 'Invalid server' });
	const refused = await refuseUnlessGuildAdmin(params.serverId, cookies, platform);
	if (!refused) return null;
	if (refused.status === 403) {
		const guildId = params.serverId;
		if (await mayUseFeature({ guildId, cookies, platform }, 'commands')) return null;
	}
	return fail(refused.status, { error: refused.error });
}

/** @type {import('./$types').Actions} */
export const actions = {
	/** "Sync commands now": send this server's command list to Discord. */
	sync: async (event) => {
		const no = await denied(event);
		if (no) return no;
		const { platform, params } = event;
		const db = (platform as any)?.env?.DB;
		if (!db) return fail(500, { error: 'Database not available' });
		const result = await syncGuildCommandsNow(db, params.serverId, (platform as any)?.env);
		if (!result.success) return fail(502, { error: result.error || 'Sync failed' });
		return { success: true, synced: result.registered ?? 0 };
	},

	/** "Add moderation commands": kick, ban, timeout and untimeout, created switched off. */
	addModeration: async (event) => {
		const no = await denied(event);
		if (no) return no;
		const { platform, params, cookies } = event;
		const db = (platform as any)?.env?.DB;
		if (!db) return fail(500, { error: 'Database not available' });
		const result = await installModerationPack(
			db,
			params.serverId,
			cookies.get('discord_user_id') ?? null
		);
		return { success: true, ...result };
	},

	toggle: async (event) => {
		const no = await denied(event);
		if (no) return no;
		const { request, platform, params } = event;
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const formData = await request.formData();
		const id = formData.get('id');
		const guildId = params.serverId;
		const enabled = formData.get('enabled') === 'true';

		if (!id || !guildId) {
			return fail(400, { error: 'Command ID and Guild ID are required' });
		}

		try {
			// Built-ins toggle as a per-guild override. Which kind of command this is
			// comes from the command row, not from the form's is_built_in field.
			const result = await setCommandEnabled(
				db,
				(platform as any)?.env,
				guildId,
				parseInt(id as string),
				enabled
			);
			if (!result.ok) {
				return fail(result.status, { error: result.error });
			}

			return {
				success: true,
				message: enabled ? 'Command enabled & synced' : 'Command disabled & synced',
			};
		} catch (error) {
			log.error('Toggle command error:', error);
			return fail(500, { error: 'Failed to toggle command' });
		}
	},

	delete: async (event) => {
		const no = await denied(event);
		if (no) return no;
		const { request, platform, params } = event;
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const formData = await request.formData();
		const id = formData.get('id');
		const guildId = params.serverId;

		if (!id || !guildId) {
			return fail(400, { error: 'Command ID and Guild ID are required' });
		}

		try {
			const result = await deleteCommand(db, parseInt(id as string), guildId);

			if (!result.success) {
				return fail(500, { error: result.error });
			}

			// Auto-sync to Discord (the bulk PUT will remove the deleted command)
			await syncGuildCommands(db, guildId, (platform as any)?.env);

			return { success: true, message: 'Command deleted & synced!' };
		} catch (error) {
			log.error('Delete command error:', error);
			return fail(500, { error: 'Failed to delete command' });
		}
	},
};
