import { mayUseFeature } from '$lib/server/feature-access.js';
import { error, fail, redirect } from '@sveltejs/kit';
import {
	ACTION_TYPES,
	BUILT_IN_GUILD_ID,
	COMMAND_TEMPLATE_VARIABLES,
	COMMAND_USER_SOURCES,
	COMMON_OPTION_TYPES,
	deleteCommand,
	forkBuiltInCommand,
	getBuiltInCommandForGuild,
	getForkOfBuiltIn,
	isAlwaysEnabledBuiltIn,
	getCommand,
	OPTION_TYPES,
	PERMISSION_FLAGS,
	PERMISSION_PRESETS,
	RESPONSE_TYPES,
	setBuiltInCommandOverride,
	updateCommand,
} from '$lib/db/commands.js';
import { syncGuildCommands } from '$lib/discord/commands.js';
import { accessRulesFrom, parseCommandForm } from '$lib/server/command-form.js';
import { getGuildWebhooks } from '$lib/db/webhooks.js';
import { getGuildContributedActions, getGuildContributedVariables } from '$lib/db/integrations.js';
import { log } from '$lib/db/logger.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent, params, url }) {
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
	const commandId = parseInt(params.commandId);

	if (!db) {
		throw error(500, 'Database not available');
	}

	if (isNaN(commandId)) {
		throw error(400, 'Invalid command ID');
	}

	try {
		const isBuiltIn = url?.searchParams?.get('builtin') === 'true';
		let command;

		if (isBuiltIn) {
			// A server that has its own copy edits that, not the original.
			const fork = await getForkOfBuiltIn(db, guildId, commandId);
			if (fork) throw redirect(302, `/admin/${guildId}/commands/${fork.id}`);
			command = await getBuiltInCommandForGuild(db, guildId, commandId);
		} else {
			command = await getCommand(db, commandId, guildId);
		}

		if (!command) {
			throw error(404, 'Command not found');
		}

		// If it's a built-in command loaded via regular path, require explicit builtin query.
		if (!isBuiltIn && command.is_built_in && !parentData.isSuperAdmin) {
			throw redirect(302, `/admin/${params.serverId}/commands`);
		}

		// Load webhooks for this guild
		const webhooks = await getGuildWebhooks(db, guildId);
		const enabledWebhooks = webhooks
			.filter((w) => w.enabled)
			.map((w) => ({
				id: w.id,
				name: w.name,
				description: w.description,
				method: w.method,
			}));

		// Merge in actions contributed by this guild's enabled integrations.
		const contributedActions = await getGuildContributedActions(db, guildId);
		const contributedVariables = await getGuildContributedVariables(db, guildId);

		return {
			command,
			isSuperAdmin: parentData.isSuperAdmin || false,
			// Whether a superadmin may change this built-in for this server alone.
			canForkBuiltIn: !!command.is_built_in && !isAlwaysEnabledBuiltIn(command),
			// This command is the server's own copy of a built-in.
			isBuiltInCopy: !!command.forked_from,
			// Meta info for the UI
			actionTypes: { ...ACTION_TYPES, ...contributedActions },
			optionTypes: OPTION_TYPES,
			commonOptionTypes: COMMON_OPTION_TYPES,
			responseTypes: RESPONSE_TYPES,
			templateVariables: { ...COMMAND_TEMPLATE_VARIABLES, ...contributedVariables },
			userSources: COMMAND_USER_SOURCES,
			permissionFlags: PERMISSION_FLAGS,
			permissionPresets: PERMISSION_PRESETS,
			webhooks: enabledWebhooks,
		};
	} catch (err) {
		if (err.status) throw err;
		log.error('Failed to load command:', err);
		throw error(500, 'Failed to load command');
	}
}

/** @type {import('./$types').Actions} */
export const actions = {
	update: async ({ request, platform, params, cookies }) => {
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const formData = await request.formData();
		let id = params.commandId;
		const guildId = params.serverId;
		let isBuiltIn = formData.get('is_built_in') === 'true';

		if (!id || !guildId) {
			return fail(400, { error: 'Command ID and Guild ID are required' });
		}

		const userId = cookies.get('discord_user_id');
		const isSuperAdmin = checkIsSuperAdmin(userId, platform);

		// Built-in commands support per-guild permission overrides for server admins.
		// Full built-in command editing remains superadmin-only.
		if (isBuiltIn) {
			const defaultMemberPermissions =
				(formData.get('default_member_permissions') as string | null) || null;

			if (!isSuperAdmin) {
				const result = await setBuiltInCommandOverride(db, params.serverId, parseInt(id), {
					default_member_permissions: defaultMemberPermissions,
					access_rules: accessRulesFrom(formData),
				});

				if (!result.success) {
					return fail(500, {
						error: result.error || 'Failed to update built-in command permissions',
					});
				}

				await syncGuildCommands(db, params.serverId, (platform as any)?.env);
				throw redirect(302, `/admin/${params.serverId}/commands?updated=true`);
			}

			if (formData.get('scope') === 'global') {
				// Chosen explicitly: this changes the built-in for every server.
				formData.set('guild_id', BUILT_IN_GUILD_ID);
			} else {
				// The default: change it for this server only, by editing this server's copy
				// (made now if it has none) and leaving the built-in alone.
				const forked = await forkBuiltInCommand(db, guildId, parseInt(id), userId);
				if (!forked.success) {
					return fail(400, {
						error: forked.error || 'Could not make a copy for this server',
					});
				}
				id = String(forked.id);
				isBuiltIn = false;
				formData.set('guild_id', guildId);
			}
		}

		const parsed = parseCommandForm(formData);
		if (parsed.name && !/^[\w-]{1,32}$/.test(parsed.name)) {
			return fail(400, { error: 'Invalid command name format' });
		}

		const updates: Record<string, any> = {
			ephemeral: parsed.ephemeral,
			ephemeral_option: parsed.ephemeralOption,
			defer: parsed.defer,
			context_menu_user: parsed.contextMenuUser,
			context_menu_message: parsed.contextMenuMessage,
			require_voice: parsed.requireVoice,
			response_content: parsed.responseContent,
			options: parsed.options,
			// updateCommand builds the stored action_config from `actions`.
			actions: parsed.actions,
			action_type: parsed.actionType,
			default_member_permissions: parsed.defaultMemberPermissions,
			dm_permission: false, // Guild commands typically don't work in DMs
		};
		if (parsed.name) updates.name = parsed.name.toLowerCase();
		if (formData.get('description') !== null) updates.description = parsed.description;
		if (formData.get('response_type')) updates.response_type = parsed.responseType;
		if (parsed.responseType === 'embed') updates.response_embed = parsed.responseEmbed;
		// Role ids belong to one server, so a global built-in row never carries them.
		if (!isBuiltIn) updates.access_rules = parsed.accessRules;

		try {
			const result = await updateCommand(
				db,
				parseInt(id),
				updates,
				isBuiltIn && isSuperAdmin ? BUILT_IN_GUILD_ID : params.serverId
			);

			if (!result.success) {
				return fail(500, { error: result.error });
			}

			// A superadmin's edit above changes the built-in for every server, and role ids belong to
			// one server. So the role rules on this form are saved as THIS server's override (its
			// permission and enabled settings are left as they were).
			if (isBuiltIn && isSuperAdmin && formData.has('allow_roles')) {
				const saved = await setBuiltInCommandOverride(db, params.serverId, parseInt(id), {
					access_rules: accessRulesFrom(formData),
				});
				if (!saved.success) {
					return fail(500, { error: saved.error || 'Failed to save the role rules' });
				}
			}

			// Auto-sync to Discord (use the actual serverId for sync, not __built_in__)
			const syncGuildId = isBuiltIn ? params.serverId : guildId;
			await syncGuildCommands(db, syncGuildId, (platform as any)?.env);

			// Redirect back to commands list on success
			throw redirect(302, `/admin/${params.serverId}/commands?updated=true`);
		} catch (err) {
			// Re-throw redirects
			if (err.status === 302) throw err;

			log.error('Update command error:', err);
			return fail(500, { error: 'Failed to update command' });
		}
	},

	delete: async ({ platform, params }) => {
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const guildId = params.serverId;

		if (!guildId) {
			return fail(400, { error: 'Guild ID is required' });
		}

		try {
			const result = await deleteCommand(db, parseInt(params.commandId), guildId);

			if (!result.success) {
				return fail(500, { error: result.error });
			}

			// Auto-sync to Discord (the bulk PUT will remove the deleted command)
			await syncGuildCommands(db, guildId, (platform as any)?.env);

			throw redirect(302, `/admin/${params.serverId}/commands?deleted=true`);
		} catch (err) {
			if (err.status === 302) throw err;
			log.error('Delete command error:', err);
			return fail(500, { error: 'Failed to delete command' });
		}
	},
};
