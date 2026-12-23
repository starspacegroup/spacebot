import { mayUseFeature } from '$lib/server/feature-access.js';
import { parseCommandForm } from '$lib/server/command-form.js';
import { fail, redirect } from '@sveltejs/kit';
import {
	ACTION_TYPES,
	COMMAND_TEMPLATE_VARIABLES,
	COMMAND_USER_SOURCES,
	COMMON_OPTION_TYPES,
	createCommand,
	getGuildCommands,
	OPTION_TYPES,
	PERMISSION_FLAGS,
	PERMISSION_PRESETS,
	RESPONSE_TYPES,
} from '$lib/db/commands.js';
import { syncGuildCommands } from '$lib/discord/commands.js';
import { getGuildWebhooks } from '$lib/db/webhooks.js';
import { getGuildContributedActions, getGuildContributedVariables } from '$lib/db/integrations.js';
import { log } from '$lib/db/logger.js';
import { checkPlanLimit } from '$lib/db/server-plans.js';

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

	// Load webhooks for this guild
	const db = (platform as any)?.env?.DB;
	const webhooks = db ? await getGuildWebhooks(db, guildId) : [];
	const enabledWebhooks = webhooks
		.filter((w) => w.enabled)
		.map((w) => ({
			id: w.id,
			name: w.name,
			description: w.description,
			method: w.method,
		}));

	// Merge in actions contributed by this guild's enabled integrations so they
	// appear alongside the built-in action types in the builder.
	const contributedActions = db ? await getGuildContributedActions(db, guildId) : {};
	// ...and their template variables, grouped in the editor's {} Variable picker.
	const contributedVariables = db ? await getGuildContributedVariables(db, guildId) : {};

	return {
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
}

/** @type {import('./$types').Actions} */
export const actions = {
	default: async ({ request, cookies, platform, params }) => {
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const formData = await request.formData();
		const guildId = params.serverId;
		const userId = cookies.get('discord_user_id');

		if (!guildId) {
			return fail(400, { error: 'Guild ID is required' });
		}

		const parsed = parseCommandForm(formData);
		const { name, description } = parsed;

		// Validation
		if (!name || !description) {
			return fail(400, {
				error: 'Name and description are required',
				values: { name, description },
			});
		}

		// Validate command name
		if (!/^[\w-]{1,32}$/.test(name)) {
			return fail(400, {
				error: 'Command name must be 1-32 characters, lowercase, alphanumeric or hyphens',
				values: { name, description },
			});
		}

		try {
			// Check the safety ceiling — if over it, create as disabled
			const allCommands = await getGuildCommands(db, guildId, { enabledOnly: true });
			const activeCount = allCommands.length;
			const planCheck = await checkPlanLimit(db, guildId, 'commands', activeCount);
			const enabledByDefault = planCheck.allowed;

			const result = await createCommand(db, {
				guild_id: guildId,
				name: name.toLowerCase(),
				description,
				enabled: enabledByDefault,
				options: parsed.options,
				ephemeral: parsed.ephemeral,
				ephemeral_option: parsed.ephemeralOption,
				defer: parsed.defer,
				action_type: parsed.actionType,
				action_config: { actions: parsed.actions },
				response_type: parsed.responseType,
				response_content: parsed.responseContent,
				response_embed: parsed.responseEmbed,
				default_member_permissions: parsed.defaultMemberPermissions,
				access_rules: parsed.accessRules,
				dm_permission: false, // Guild commands typically don't work in DMs
				context_menu_user: parsed.contextMenuUser,
				context_menu_message: parsed.contextMenuMessage,
				require_voice: parsed.requireVoice,
				created_by: userId,
			});

			if (!result.success) {
				return fail(500, { error: result.error });
			}

			// Auto-sync to Discord
			await syncGuildCommands(db, guildId, (platform as any)?.env);

			// Redirect back to commands list on success (note if created disabled due to quota)
			const createdParam = enabledByDefault ? 'created=true' : 'created=disabled';
			throw redirect(302, `/admin/${params.serverId}/commands?${createdParam}`);
		} catch (error) {
			// Re-throw redirects
			if (error.status === 302) throw error;

			log.error('Create command error:', error);
			return fail(500, { error: 'Failed to create command' });
		}
	},
};
