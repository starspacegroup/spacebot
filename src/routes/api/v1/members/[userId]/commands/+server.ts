/**
 * External API v1 — the commands one member can run.
 *
 * GET /api/v1/members/:userId/commands
 *
 * The same answer `/help` gives that member: the guild's commands, filtered by
 * their permissions and the role rules. Roles are read from Discord on each
 * call; `role_ids` lists the ones held (not @everyone), so a caller can gate on
 * one. `restricted` is true for a command that a member
 * with only @everyone could not run.
 *
 * As with `/api/v1/members/:userId`, the caller is trusted to have established
 * that the person asking owns the account. A user who is not in the server
 * answers `member: false` with no roles or commands. Any Discord failure is an error,
 * never a guess.
 *
 * Requires scopes: members:read and commands:read
 * Auth: Bearer <api_key>
 */

import { json } from '@sveltejs/kit';
import { authenticateApiKey, hasScope } from '$lib/api-auth.js';
import { getEnv } from '$lib/env.js';
import { log } from '$lib/db/logger.js';
import { collectGuildCommands } from '$lib/discord/commands.js';
import { buildHelpEntries } from '$lib/discord/help.js';
import { memberGuildPermissions } from '$lib/discord/member-permissions.js';

const DISCORD_API = 'https://discord.com/api/v10';
const SNOWFLAKE = /^\d{5,32}$/;
const HEADERS = { 'cache-control': 'private, max-age=60' };

export async function GET({ request, platform, params }) {
	const auth = await authenticateApiKey(request, platform);
	if (!auth.authenticated) {
		return json({ error: auth.error }, { status: auth.status });
	}
	if (!hasScope(auth, 'members:read') || !hasScope(auth, 'commands:read')) {
		return json(
			{ error: 'Insufficient scope. Required: members:read, commands:read' },
			{ status: 403 }
		);
	}

	const userId = String(params.userId || '');
	if (!SNOWFLAKE.test(userId)) {
		return json({ error: 'Invalid user id' }, { status: 400 });
	}

	const db = (platform as any)?.env?.DB;
	const token = getEnv('DISCORD_BOT_TOKEN', platform);
	if (!db || !token) {
		return json({ error: 'Not available' }, { status: 503 });
	}

	try {
		const discord = (path: string) =>
			fetch(`${DISCORD_API}${path}`, { headers: { Authorization: `Bot ${token}` } });
		const guildPath = `/guilds/${auth.guildId}`;

		const memberRes = await discord(`${guildPath}/members/${userId}`);
		if (memberRes.status === 404) {
			return json({ member: false, role_ids: [], commands: [] }, { headers: HEADERS });
		}
		const guildRes = await discord(guildPath);
		if (!memberRes.ok || !guildRes.ok) {
			return json({ error: 'Discord did not answer' }, { status: 502 });
		}
		const member = (await memberRes.json()) as { roles: string[] };
		const guild = (await guildRes.json()) as {
			owner_id: string;
			roles: { id: string; permissions: string }[];
		};

		const permissions = memberGuildPermissions({
			guildId: auth.guildId,
			ownerId: guild.owner_id,
			userId,
			memberRoles: member.roles,
			guildRoles: guild.roles,
		});
		const all = await collectGuildCommands(db, auth.guildId);
		const everyone = guild.roles.find((role) => role.id === auth.guildId);
		const open = new Set(
			buildHelpEntries(all, { permissions: everyone?.permissions, roles: [] }).map(
				(c) => c.name
			)
		);
		const commands = buildHelpEntries(all, { permissions, roles: member.roles }).map((c) => ({
			...c,
			restricted: !open.has(c.name),
		}));

		return json({ member: true, role_ids: member.roles, commands }, { headers: HEADERS });
	} catch (error) {
		log.error('[API v1] Error resolving member commands:', error);
		return json({ error: 'Failed to resolve commands' }, { status: 500 });
	}
}
