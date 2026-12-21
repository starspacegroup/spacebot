import { parseRoleIds } from '$lib/server/role-ids';
import { fail, redirect } from '@sveltejs/kit';
import { log } from '$lib/db/logger.js';
import {
	getGuildSettings,
	saveGuildSettings,
	DEFAULT_SETTINGS,
	normalizeLocalRunnerAssistPolicy,
} from '$lib/db/settings.js';
import { getGuildWebhooks, createWebhook, updateWebhook, deleteWebhook } from '$lib/db/webhooks.js';
import {
	getGuildBranding,
	mergeBranding,
	saveGuildBranding,
	validateBranding,
} from '$lib/db/branding.js';
import { getAnnouncementChannel, setAnnouncementChannel } from '$lib/server/announcements.js';
import { getGuildListing } from '$lib/db/server-listings.js';
import { hasFullAdminPermission, verifyGuildAdmin } from '$lib/discord/guilds.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';

/**
 * Verify the user may mutate this guild's settings from a form action.
 * Actions have no parent() data, so this mirrors load()'s "superadmin OR
 * full administrator" gate using the shared guild helpers. In dev-auth-bypass
 * mode verifyGuildAdmin short-circuits to authorized. Returns a fail()
 * response to short-circuit on denial, or null when authorized.
 */
async function verifyActionAdmin(userId: string, serverId: string, platform: any, cookies: any) {
	if (checkIsSuperAdmin(userId, platform)) return null;

	const accessToken = cookies.get('discord_access_token');
	const verification = await verifyGuildAdmin(serverId, accessToken, cookies);
	if (!verification?.authorized || !hasFullAdminPermission(verification.guild)) {
		return fail(403, {
			success: false,
			message: 'You do not have permission to manage this server.',
		});
	}
	return null;
}

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent, params }) {
	// Validate that serverId is a Discord snowflake (numeric string, 17-20 digits)
	if (!/^\d{17,20}$/.test(params.serverId)) {
		throw redirect(302, '/admin');
	}

	// Get parent layout data (includes adminGuilds, selectedGuildId, user, etc.)
	const parentData = await parent();

	// Check if user is logged in via cookie
	const userId = cookies.get('discord_user_id');

	if (!userId) {
		throw redirect(302, '/login');
	}

	// Get the server ID from the route params
	const serverId = params.serverId;

	// Check if current user is a superadmin (has access to everything)
	const isSuperAdmin = checkIsSuperAdmin(userId, platform);

	// Use adminGuilds from parent layout
	const adminGuilds = parentData.adminGuilds || [];

	// Check if user has access to this specific server
	const hasAccessToServer = isSuperAdmin || adminGuilds.some((g) => g.id === serverId);

	if (!hasAccessToServer) {
		throw redirect(302, '/admin');
	}

	// Get guild info
	const guild = adminGuilds.find((g) => g.id === serverId);

	// Check if user has full administrator permission (not just MANAGE_GUILD)
	const hasFullAdminAccess = isSuperAdmin || hasFullAdminPermission(guild);

	// Only administrators can access settings
	if (!hasFullAdminAccess) {
		throw redirect(302, `/admin/${serverId}`);
	}

	// Load server settings from database
	const db = (platform as any)?.env?.DB;
	const dbSettings = db ? await getGuildSettings(db, serverId) : DEFAULT_SETTINGS;
	const branding = db ? mergeBranding(await getGuildBranding(db, serverId)) : mergeBranding(null);
	// The public listing has its own page. Settings only needs to know whether it is live,
	// for the link card.
	const listingRow = db ? await getGuildListing(db, serverId) : null;
	const listingLive = Boolean(listingRow?.listed) && listingRow?.review_status !== 'rejected';

	// Map database settings to UI format
	const settings = {
		prefix: dbSettings.prefix || '!',
		loggingChannelId: dbSettings.log_channel_id || null,
		loggingChannelName: null, // Would need to fetch from Discord API
		announcementChannelId: db ? await getAnnouncementChannel(db, serverId) : null,
		moderationRoleId: dbSettings.moderation_role_id || null,
		timezone: dbSettings.timezone || null,
		logEmbedColors: dbSettings.log_embed_colors || {},
		excludedCategories: dbSettings.excluded_categories || [],
	};

	// Permission settings - load from database or use defaults
	const dbPermSettings = dbSettings.permission_settings || {};
	const permissionSettings = {
		viewDashboard: {
			permission: dbPermSettings.viewDashboard?.permission || 'MANAGE_GUILD',
			roles: dbPermSettings.viewDashboard?.roles || [],
		},
		viewLogs: {
			permission: dbPermSettings.viewLogs?.permission || 'MANAGE_GUILD',
			roles: dbPermSettings.viewLogs?.roles || [],
		},
		manageAutomations: {
			permission: dbPermSettings.manageAutomations?.permission || 'MANAGE_GUILD',
			roles: dbPermSettings.manageAutomations?.roles || [],
		},
		manageCommands: {
			permission: dbPermSettings.manageCommands?.permission || 'MANAGE_GUILD',
			roles: dbPermSettings.manageCommands?.roles || [],
		},
		// Sensitive sections: roles only. Manage Server alone never opens these.
		manageReleases: { roles: dbPermSettings.manageReleases?.roles || [] },
		manageContracts: { roles: dbPermSettings.manageContracts?.roles || [] },
		downloadRecords: { roles: dbPermSettings.downloadRecords?.roles || [] },
		// Access server settings (this page) - always requires ADMINISTRATOR
		manageSettings: {
			permission: 'ADMINISTRATOR',
			roles: [], // Cannot be overridden - always requires admin
		},
		localRunnerAssist: normalizeLocalRunnerAssistPolicy(dbPermSettings.localRunnerAssist),
	};

	// Load webhooks for this guild
	const webhooks = db ? await getGuildWebhooks(db, serverId) : [];

	// Available Discord permissions for the dropdown
	const discordPermissions = [
		{ value: 'ADMINISTRATOR', label: 'Administrator', description: 'Full server control' },
		{
			value: 'MANAGE_GUILD',
			label: 'Manage Server',
			description: 'Can change server settings',
		},
		{
			value: 'MANAGE_CHANNELS',
			label: 'Manage Channels',
			description: 'Can create/edit channels',
		},
		{ value: 'MANAGE_ROLES', label: 'Manage Roles', description: 'Can create/edit roles' },
		{ value: 'MANAGE_MESSAGES', label: 'Manage Messages', description: 'Can delete messages' },
		{ value: 'KICK_MEMBERS', label: 'Kick Members', description: 'Can kick members' },
		{ value: 'BAN_MEMBERS', label: 'Ban Members', description: 'Can ban members' },
		{
			value: 'MODERATE_MEMBERS',
			label: 'Moderate Members',
			description: 'Can timeout members',
		},
	];

	// Available HTTP methods for webhooks
	const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

	return {
		serverId,
		guild,
		settings,
		permissionSettings,
		discordPermissions,
		hasFullAdminAccess,
		isServerOwner: guild?.owner === true,
		webhooks,
		httpMethods,
		branding,
		listingLive,
	};
}

/** @type {import('./$types').Actions} */
export const actions = {
	/**
	 * Update server settings
	 */
	updateSettings: async ({ request, cookies, platform, params }) => {
		const userId = cookies.get('discord_user_id');
		const serverId = params.serverId;

		if (!userId) {
			return fail(401, { success: false, message: 'Not authenticated' });
		}

		const denied = await verifyActionAdmin(userId, serverId, platform, cookies);
		if (denied) return denied;

		const formData = await request.formData();
		const loggingChannelId = formData.get('loggingChannelId');
		const timezone = formData.get('timezone') || null;
		const brandingValidation = validateBranding({
			display_name: formData.get('brandingDisplayName'),
			accent_color: formData.get('brandingAccentColor'),
			logo_url: formData.get('brandingLogoUrl'),
			banner_url: formData.get('brandingBannerUrl'),
			public_tagline: formData.get('brandingTagline'),
		});

		if (!brandingValidation.ok) {
			return fail(400, {
				success: false,
				message:
					Object.values(brandingValidation.errors)[0] || 'Branding settings are invalid.',
				brandingErrors: brandingValidation.errors,
			});
		}

		// Excluded log categories (JSON string from hidden input)
		let excludedCategories = [];
		const excludedCategoriesRaw = formData.get('excludedCategories');
		if (excludedCategoriesRaw) {
			try {
				const parsed = JSON.parse(excludedCategoriesRaw as string);
				if (Array.isArray(parsed)) {
					excludedCategories = parsed.filter((c) => typeof c === 'string');
				}
			} catch {
				// Invalid JSON, ignore
			}
		}

		// Log embed colors (JSON string from hidden input)
		const logEmbedColors = {};
		const logEmbedColorsRaw = formData.get('logEmbedColors');
		if (logEmbedColorsRaw) {
			try {
				const parsed = JSON.parse(logEmbedColorsRaw as string);
				// Validate: only allow hex color values per category
				for (const [key, value] of Object.entries(parsed)) {
					if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)) {
						logEmbedColors[key] = value;
					}
				}
			} catch {
				// Invalid JSON, ignore and use empty
			}
		}

		// Permission settings
		const viewDashboardPerm = formData.get('viewDashboardPerm') || 'MANAGE_GUILD';
		const viewLogsPerm = formData.get('viewLogsPerm') || 'MANAGE_GUILD';
		const manageAutomationsPerm = formData.get('manageAutomationsPerm') || 'MANAGE_GUILD';
		const manageCommandsPerm = formData.get('manageCommandsPerm') || 'MANAGE_GUILD';
		const localRunnerEnabled = formData.get('localRunnerEnabled') === 'on';
		const localRunnerAllowedUsersRaw = String(formData.get('localRunnerAllowedUsers') || '');
		const localRunnerAllowedUsers = [
			...new Set(
				localRunnerAllowedUsersRaw
					.split(/[\s,]+/)
					.map((id) => id.trim())
					.filter((id) => /^\d{17,20}$/.test(id))
			),
		];

		log.info(`[Settings] Updating settings for server ${serverId}:`, {
			loggingChannelId,
			viewDashboardPerm,
			viewLogsPerm,
			manageAutomationsPerm,
			manageCommandsPerm,
			localRunnerEnabled,
			localRunnerAllowedUsersCount: localRunnerAllowedUsers.length,
		});

		// Save settings to database
		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { success: false, message: 'Database not available' });
		}

		// Role lists are not on every form. Keep what is saved unless this form sends them.
		const savedRoles = (await getGuildSettings(db, serverId))?.permission_settings ?? {};
		const keep = (key: string): string[] =>
			Array.isArray(savedRoles?.[key]?.roles) ? savedRoles[key].roles : [];
		const rolesFor = (key: string, field: string): string[] =>
			formData.has(field) ? parseRoleIds(formData.get(field)) : keep(key);
		const viewDashboardRoles = rolesFor('viewDashboard', 'viewDashboardRoles');
		const viewLogsRoles = rolesFor('viewLogs', 'viewLogsRoles');
		const manageAutomationsRoles = rolesFor('manageAutomations', 'manageAutomationsRoles');
		const manageCommandsRoles = rolesFor('manageCommands', 'manageCommandsRoles');
		const manageReleasesRoles = rolesFor('manageReleases', 'manageReleasesRoles');
		const manageContractsRoles = rolesFor('manageContracts', 'manageContractsRoles');
		const downloadRecordsRoles = rolesFor('downloadRecords', 'downloadRecordsRoles');

		try {
			// saveGuildSettings catches their own errors and
			// report them in the return value rather than throwing, so discarding
			// the result meant a failed write still answered "Settings updated
			// successfully!". saveGuildBranding throws, so the outer catch covers it.
			const savedSettings = await saveGuildSettings(db, serverId, {
				logging_enabled: !!loggingChannelId, // Enable logging if a channel is set
				log_channel_id: loggingChannelId || null,
				log_embed_colors: logEmbedColors,
				excluded_categories: excludedCategories,
				timezone: timezone,
				permission_settings: {
					viewDashboard: { permission: viewDashboardPerm, roles: viewDashboardRoles },
					viewLogs: { permission: viewLogsPerm, roles: viewLogsRoles },
					manageAutomations: {
						permission: manageAutomationsPerm,
						roles: manageAutomationsRoles,
					},
					manageCommands: { permission: manageCommandsPerm, roles: manageCommandsRoles },
					manageReleases: { roles: manageReleasesRoles },
					manageContracts: { roles: manageContractsRoles },
					downloadRecords: { roles: downloadRecordsRoles },
					manageSettings: { permission: 'ADMINISTRATOR', roles: [] },
					localRunnerAssist: {
						enabled: localRunnerEnabled,
						allowedUserIds: localRunnerAllowedUsers,
					},
				},
			});
			if (savedSettings && savedSettings.success === false) {
				log.error(
					`[Settings] Failed to save settings for server ${serverId}: ${savedSettings.error}`
				);
				return fail(500, { success: false, message: 'Failed to save settings' });
			}

			// Own column, own query. A form without the field leaves it alone.
			if (formData.has('announcementChannelId')) {
				const wanted = String(formData.get('announcementChannelId') || '') || null;
				const problem = await setAnnouncementChannel(db, serverId, wanted);
				if (problem) return fail(400, { success: false, message: problem });
			}

			await saveGuildBranding(db, serverId, brandingValidation.value, userId);

			return {
				success: true,
				message: 'Settings updated successfully!',
			};
		} catch (error) {
			log.error(`[Settings] Failed to save settings for server ${serverId}:`, error);
			return fail(500, { success: false, message: 'Failed to save settings' });
		}
	},

	/**
	 * Create a new webhook
	 */
	createWebhook: async ({ request, cookies, platform, params }) => {
		const userId = cookies.get('discord_user_id');
		const serverId = params.serverId;

		if (!userId) {
			return fail(401, { success: false, message: 'Not authenticated' });
		}

		const denied = await verifyActionAdmin(userId, serverId, platform, cookies);
		if (denied) return denied;

		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { success: false, message: 'Database not available' });
		}

		const formData = await request.formData();
		const name = formData.get('webhookName');
		const description = formData.get('webhookDescription');
		const url = formData.get('webhookUrl');
		const method = formData.get('webhookMethod') || 'POST';

		// Parse custom headers (key:value pairs, one per line)
		const headersRaw = (formData.get('webhookHeaders') || '') as string;
		const headers = {};
		if (headersRaw.trim()) {
			for (const line of headersRaw.split('\n')) {
				const colonIdx = line.indexOf(':');
				if (colonIdx > 0) {
					const key = line.substring(0, colonIdx).trim();
					const value = line.substring(colonIdx + 1).trim();
					if (key) headers[key] = value;
				}
			}
		}

		log.info(`[Settings] Creating webhook for server ${serverId}:`, { name, method });

		const result = await createWebhook(
			db,
			serverId,
			{
				name,
				description,
				url,
				method,
				headers,
				enabled: true,
			},
			userId
		);

		if (!result.success) {
			return fail(400, { success: false, message: result.error });
		}

		return {
			success: true,
			message: 'Webhook created successfully!',
		};
	},

	/**
	 * Update an existing webhook
	 */
	updateWebhook: async ({ request, cookies, platform, params }) => {
		const userId = cookies.get('discord_user_id');
		const serverId = params.serverId;

		if (!userId) {
			return fail(401, { success: false, message: 'Not authenticated' });
		}

		const denied = await verifyActionAdmin(userId, serverId, platform, cookies);
		if (denied) return denied;

		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { success: false, message: 'Database not available' });
		}

		const formData = await request.formData();
		const webhookId = formData.get('webhookId');
		const name = formData.get('webhookName');
		const description = formData.get('webhookDescription');
		const url = formData.get('webhookUrl');
		const method = formData.get('webhookMethod') || 'POST';
		const enabled = formData.get('webhookEnabled') === 'on';

		// Parse custom headers
		const headersRaw = (formData.get('webhookHeaders') || '') as string;
		const headers = {};
		if (headersRaw.trim()) {
			for (const line of headersRaw.split('\n')) {
				const colonIdx = line.indexOf(':');
				if (colonIdx > 0) {
					const key = line.substring(0, colonIdx).trim();
					const value = line.substring(colonIdx + 1).trim();
					if (key) headers[key] = value;
				}
			}
		}

		log.info(`[Settings] Updating webhook ${webhookId} for server ${serverId}`);

		const result = await updateWebhook(db, parseInt(webhookId as string), serverId, {
			name,
			description,
			url,
			method,
			headers,
			enabled,
		});

		if (!result.success) {
			return fail(400, { success: false, message: result.error });
		}

		return {
			success: true,
			message: 'Webhook updated successfully!',
		};
	},

	/**
	 * Delete a webhook
	 */
	deleteWebhook: async ({ request, cookies, platform, params }) => {
		const userId = cookies.get('discord_user_id');
		const serverId = params.serverId;

		if (!userId) {
			return fail(401, { success: false, message: 'Not authenticated' });
		}

		const denied = await verifyActionAdmin(userId, serverId, platform, cookies);
		if (denied) return denied;

		const db = (platform as any)?.env?.DB;
		if (!db) {
			return fail(500, { success: false, message: 'Database not available' });
		}

		const formData = await request.formData();
		const webhookId = formData.get('webhookId');

		log.info(`[Settings] Deleting webhook ${webhookId} for server ${serverId}`);

		const result = await deleteWebhook(db, parseInt(webhookId as string), serverId);

		if (!result.success) {
			return fail(400, { success: false, message: result.error });
		}

		return {
			success: true,
			message: 'Webhook deleted successfully!',
		};
	},
};
