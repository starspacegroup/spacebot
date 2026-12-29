/**
 * Integration roles
 *
 * Lets an integration mark members of its official server with roles, for
 * example "played the game" or "in the top 10". SpaceBot creates every such role
 * itself, with no permissions, and remembers its id. An integration names a role
 * by its own key and never by a Discord id, so it cannot give out or take away
 * a role the server made.
 */

import { log } from '../log.js';

/** Discord's codes for a 404: the member is not in the server, or the role is gone. */
const UNKNOWN_MEMBER = 10007;
const UNKNOWN_ROLE = 10011;

export const MAX_MEMBERS = 25;
export const MAX_ROLES = 10;

export type RoleRequest = {
	role: { key: string; name: string; color: number };
	/** 'add' gives the role and takes it from nobody; 'exact' also takes it from everyone else. */
	mode: 'add' | 'exact';
	users: string[];
};

/** Read and check a request body. Returns the request, or what is wrong with it. */
export function parseRoleRequest(body: any): RoleRequest | { error: string } {
	const { role, add, members } = body ?? {};
	if (typeof role?.key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(role.key)) {
		return { error: "'role.key' must be lowercase letters, numbers and hyphens" };
	}
	if (typeof role.name !== 'string' || !role.name.trim() || role.name.length > 100) {
		return { error: "'role.name' must be 1 to 100 characters" };
	}
	const color = role.color ?? 0;
	if (!Number.isInteger(color) || color < 0 || color > 0xffffff) {
		return { error: "'role.color' must be a number from 0 to 0xffffff" };
	}
	if ((add === undefined) === (members === undefined)) {
		return { error: "Send either 'add' or 'members'" };
	}
	const users = add ?? members;
	if (
		!Array.isArray(users) ||
		users.length > MAX_MEMBERS ||
		!users.every((id) => typeof id === 'string' && /^\d{17,20}$/.test(id))
	) {
		return { error: `The members must be at most ${MAX_MEMBERS} Discord user ids` };
	}
	return {
		role: { key: role.key, name: role.name.trim(), color },
		mode: add === undefined ? 'exact' : 'add',
		users: [...new Set(users as string[])],
	};
}

type Context = { db: any; discord: any; integrationId: number; guildId: string; label: string };

async function savedRole({ db, integrationId, guildId }: Context, key: string) {
	const row = await db
		.prepare(
			'SELECT role_id FROM integration_roles WHERE integration_id = ? AND guild_id = ? AND role_key = ?'
		)
		.bind(integrationId, guildId, key)
		.first();
	return row ? String(row.role_id) : null;
}

/** The Discord role for a key, created on first use. */
async function ensureRole(ctx: Context, role: RoleRequest['role']): Promise<string> {
	const { db, discord, integrationId, guildId, label } = ctx;
	const saved = await savedRole(ctx, role.key);
	if (saved) return saved;

	const { n } = await db
		.prepare(
			'SELECT COUNT(*) AS n FROM integration_roles WHERE integration_id = ? AND guild_id = ?'
		)
		.bind(integrationId, guildId)
		.first();
	if (n >= MAX_ROLES) throw new Error(`An integration can have at most ${MAX_ROLES} roles`);

	const made = await discord.roles.create(
		guildId,
		{ name: role.name, color: role.color, permissions: '0', hoist: false, mentionable: false },
		`${label}: role for its members`
	);
	const id = String(made.id);
	await db
		.prepare(
			`INSERT INTO integration_roles (integration_id, guild_id, role_key, role_id) VALUES (?, ?, ?, ?)
			 ON CONFLICT (integration_id, guild_id, role_key) DO NOTHING`
		)
		.bind(integrationId, guildId, role.key, id)
		.run();
	const kept = await savedRole(ctx, role.key);
	if (kept && kept !== id) {
		// Another request made it at the same moment. Keep that one.
		await discord.roles.delete(guildId, id, `${label}: duplicate`).catch(() => {});
		return kept;
	}
	return id;
}

/**
 * Give a role to members, and in 'exact' mode take it from everyone else who got
 * it here. Safe to repeat. Throws on a Discord fault, so the caller asks again;
 * what was done until then is recorded.
 */
export async function applyIntegrationRole(ctx: Context, request: RoleRequest) {
	const { db, discord, integrationId, guildId, label } = ctx;
	const { role, mode, users } = request;
	const where = 'integration_id = ? AND guild_id = ? AND role_key = ?';
	const forget = (userId: string) =>
		db
			.prepare(`DELETE FROM integration_role_members WHERE ${where} AND user_id = ?`)
			.bind(integrationId, guildId, role.key, userId)
			.run();

	const given: string[] = [];
	const notMembers: string[] = [];
	const removed: string[] = [];
	let roleId = await ensureRole(ctx, role);
	let remade = false;

	// First take the role off people, so that a top list is never too long.
	if (mode === 'exact') {
		const { results } = await db
			.prepare(`SELECT user_id FROM integration_role_members WHERE ${where}`)
			.bind(integrationId, guildId, role.key)
			.all();
		for (const { user_id } of results as { user_id: string }[]) {
			if (users.includes(user_id)) continue;
			try {
				await discord.members.removeRole(
					guildId,
					user_id,
					roleId,
					`${label}: ${role.name}`
				);
			} catch (err: any) {
				if (err?.status !== 404) throw err; // 404: they left, or the role is gone
			}
			await forget(user_id);
			removed.push(user_id);
		}
	}

	for (let i = 0; i < users.length; i++) {
		const userId = users[i];
		try {
			await discord.members.addRole(guildId, userId, roleId, `${label}: ${role.name}`);
		} catch (err: any) {
			if (err?.code === UNKNOWN_ROLE && !remade) {
				// The server deleted the role. Make it again, once, and start over.
				remade = true;
				log.info(
					`[IntegrationRoles] ${role.key} was deleted in ${guildId}; making it again`
				);
				await db
					.prepare(`DELETE FROM integration_roles WHERE ${where} AND role_id = ?`)
					.bind(integrationId, guildId, role.key, roleId)
					.run();
				roleId = await ensureRole(ctx, role);
				given.length = notMembers.length = 0;
				i = -1;
				continue;
			}
			if (err?.code !== UNKNOWN_MEMBER) throw err;
			await forget(userId);
			notMembers.push(userId);
			continue;
		}
		await db
			.prepare(
				`INSERT INTO integration_role_members (integration_id, guild_id, role_key, user_id)
				 VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`
			)
			.bind(integrationId, guildId, role.key, userId)
			.run();
		given.push(userId);
	}
	return { given, not_members: notMembers, removed };
}
