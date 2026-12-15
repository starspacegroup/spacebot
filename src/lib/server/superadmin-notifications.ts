import { getGlobalSetting, setGlobalSetting } from '$lib/db/global-settings.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { log } from '$lib/log.js';

export const FIRST_LOGIN_DM_SETTING_KEY = 'superadmin_first_login_dm_enabled';

/**
 * The things a superadmin can ask to be DMed about, grouped for the settings
 * page. Each superadmin chooses for themselves; nobody's choice changes
 * anybody else's DMs.
 */
export const ALERT_CATEGORIES = [
	{
		key: 'user_signin',
		group: 'Users',
		label: 'A new user signs in',
		description: 'Someone signs into SpaceBot with Discord for the first time.',
	},
	{
		key: 'server_joined',
		group: 'Servers',
		label: 'SpaceBot is added to a server',
		description: 'The bot joins a server, with its name and member count.',
	},
	{
		key: 'server_left',
		group: 'Servers',
		label: 'SpaceBot is removed from a server',
		description: 'The bot leaves or is kicked from a server.',
	},
	{
		key: 'directory_listed',
		group: 'Directory',
		label: 'A server lists itself in the directory',
		description: 'A server turns on its public listing.',
	},
	{
		key: 'idea_submitted',
		group: 'Ideas',
		label: 'A new idea arrives',
		description:
			'Someone sends an idea with /idea or the Ideas page, with the title and a short excerpt.',
	},
] as const;

export type AlertCategory = (typeof ALERT_CATEGORIES)[number]['key'];

export const ALERT_CATEGORY_KEYS: string[] = ALERT_CATEGORIES.map((c) => c.key);

/** Alerts that start on for a superadmin who has never chosen. None do; see the legacy fallback. */
const DEFAULT_ON: string[] = [];

const prefsKey = (userId) => `superadmin_dm_alerts:${userId}`;

/**
 * One superadmin's saved choices. Only the categories they have actually
 * chosen are present; anything else falls back to the default.
 */
export async function getAlertPrefs(db, userId): Promise<Record<string, boolean>> {
	const raw = await getGlobalSetting(db, prefsKey(userId), null);
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		const prefs: Record<string, boolean> = {};
		for (const key of ALERT_CATEGORY_KEYS) {
			if (typeof parsed?.[key] === 'boolean') prefs[key] = parsed[key];
		}
		return prefs;
	} catch {
		return {};
	}
}

/**
 * Whether a superadmin wants this alert. Their own choice wins. Without one,
 * the old install-wide "first-login DMs" switch still decides `user_signin`,
 * so turning the feature on before per-person choices existed keeps working.
 */
export function wantsAlert(
	prefs: Record<string, boolean>,
	category: string,
	legacyFirstLogin: boolean
) {
	if (typeof prefs[category] === 'boolean') return prefs[category];
	if (category === 'user_signin') return legacyFirstLogin;
	return DEFAULT_ON.includes(category);
}

/** The full on/off picture for one superadmin, for the settings page. */
export async function getAlertSettings(db, userId): Promise<Record<string, boolean>> {
	const [prefs, legacy] = await Promise.all([
		getAlertPrefs(db, userId),
		getFirstLoginDmEnabled(db),
	]);
	return Object.fromEntries(
		ALERT_CATEGORY_KEYS.map((key) => [key, wantsAlert(prefs, key, legacy)])
	);
}

export async function setAlertPreference(db, userId, category, enabled) {
	if (!ALERT_CATEGORY_KEYS.includes(category)) {
		return { success: false, error: 'Unknown alert category' };
	}
	const prefs = await getAlertPrefs(db, userId);
	prefs[category] = Boolean(enabled);
	return setGlobalSetting(db, prefsKey(userId), JSON.stringify(prefs));
}

function getAdminUserIds(platform) {
	// Bare `process` is a ReferenceError on the Workers runtime; guard it the
	// same way superadmin-guard.ts does.
	const adminUserIds =
		platform?.env?.ADMIN_USER_IDS ||
		(typeof process !== 'undefined' ? process.env?.ADMIN_USER_IDS : '') ||
		'';
	return adminUserIds
		.split(',')
		.map((id) => id.trim())
		.filter(Boolean);
}

function formatUserLabel(user) {
	if (!user) return 'Unknown user';

	if (user.global_name && user.global_name !== user.username) {
		return `${user.global_name} (@${user.username})`;
	}

	return user.username ? `@${user.username}` : user.id;
}

export async function getFirstLoginDmEnabled(db) {
	const value = await getGlobalSetting(db, FIRST_LOGIN_DM_SETTING_KEY, 'false');
	return value === 'true';
}

export async function setFirstLoginDmEnabled(db, enabled) {
	return setGlobalSetting(db, FIRST_LOGIN_DM_SETTING_KEY, enabled ? 'true' : 'false');
}

/**
 * DM every superadmin who has this alert switched on.
 *
 * Never throws: an alert is a courtesy, and a failed DM must not break the
 * sign-in, the guild event or the listing save that caused it.
 */
export async function notifySuperAdmins(platform, category: string, message: string) {
	if (!ALERT_CATEGORY_KEYS.includes(category)) {
		return { success: false, skipped: true, reason: 'unknown_category' };
	}

	const db = platform?.env?.DB;
	const botToken =
		platform?.env?.DISCORD_BOT_TOKEN ||
		(typeof process !== 'undefined' ? process.env?.DISCORD_BOT_TOKEN : '');

	if (!db || !botToken) {
		return { success: false, skipped: true, reason: 'missing_dependencies' };
	}

	const adminUserIds = getAdminUserIds(platform);
	if (adminUserIds.length === 0) {
		return { success: false, skipped: true, reason: 'no_superadmins' };
	}

	const legacy = await getFirstLoginDmEnabled(db);
	const recipients: string[] = [];
	for (const adminUserId of adminUserIds) {
		const prefs = await getAlertPrefs(db, adminUserId);
		if (wantsAlert(prefs, category, legacy)) recipients.push(adminUserId);
	}
	if (recipients.length === 0) {
		return { success: true, skipped: true, reason: 'disabled' };
	}

	const client = createDiscordRestClient(botToken);
	const results = await Promise.allSettled(
		recipients.map(async (adminUserId) => {
			const adminUser = await client.users.fetch(adminUserId);
			await adminUser.send(message);
			return adminUserId;
		})
	);

	const deliveredTo = [];
	const failed = [];

	results.forEach((result, index) => {
		if (result.status === 'fulfilled') {
			deliveredTo.push(result.value);
			return;
		}
		failed.push({
			adminUserId: recipients[index],
			error: result.reason?.message || String(result.reason),
		});
	});

	if (failed.length > 0) {
		log.warn(`[SuperadminNotifications] Failed to deliver some ${category} DMs:`, failed);
	}

	return { success: failed.length === 0, deliveredTo, failed };
}

export function notifySuperAdminsOfFirstLogin(platform, user) {
	const signedInAtUnix = Math.floor(Date.now() / 1000);
	return notifySuperAdmins(
		platform,
		'user_signin',
		[
			'New SpaceBot user sign-in detected.',
			`User: ${formatUserLabel(user)}`,
			`User ID: ${user.id}`,
			`Signed in: <t:${signedInAtUnix}:F>`,
		].join('\n')
	);
}

export function notifyServerJoined(platform, guild) {
	return notifySuperAdmins(
		platform,
		'server_joined',
		[
			'SpaceBot was added to a server.',
			`Server: ${guild.name || 'Unknown'}`,
			`Server ID: ${guild.id}`,
			...(guild.memberCount != null ? [`Members: ${guild.memberCount}`] : []),
		].join('\n')
	);
}

export function notifyServerLeft(platform, guild) {
	return notifySuperAdmins(
		platform,
		'server_left',
		[
			'SpaceBot was removed from a server.',
			`Server: ${guild.name || 'Unknown'}`,
			`Server ID: ${guild.id}`,
			...(guild.memberCount != null ? [`Members: ${guild.memberCount}`] : []),
		].join('\n')
	);
}

export function notifyDirectoryListed(platform, guild, listing) {
	return notifySuperAdmins(
		platform,
		'directory_listed',
		[
			'A server listed itself in the directory.',
			`Server: ${guild.name || guild.id}`,
			`Server ID: ${guild.id}`,
			...(listing?.headline ? [`Headline: ${listing.headline}`] : []),
		].join('\n')
	);
}

/** Sender-written text goes into a code block, cut short, with nothing that could render. */
function excerpt(text: string, max: number) {
	const flat = String(text ?? '')
		.replace(/\s+/g, ' ')
		.replace(/`/g, "'")
		.trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function notifyIdeaSubmitted(
	platform,
	idea: {
		title?: string | null;
		body: string;
		userName?: string | null;
		userId?: string | null;
		source?: string;
		guildId?: string | null;
	}
) {
	return notifySuperAdmins(
		platform,
		'idea_submitted',
		[
			'New SpaceBot idea.',
			`Title: ${excerpt(idea.title || idea.body, 100)}`,
			`From: ${excerpt(idea.userName || 'Unknown', 60)}${idea.userId ? ` (${idea.userId})` : ''} via ${idea.source === 'command' ? '/idea' : 'the Ideas page'}`,
			...(idea.guildId ? [`Server ID: ${idea.guildId}`] : []),
			'```',
			excerpt(idea.body, 400),
			'```',
			'Review: https://spacebot.starspace.group/admin/superadmin/ideas',
		].join('\n')
	);
}
