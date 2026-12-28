/**
 * A member's guild-level permission bitfield, worked out from REST data.
 *
 * An interaction carries `member.permissions` already; `GET /guilds/{id}/members/{user}`
 * does not, so it is the OR of the @everyone role (its id is the guild's) and
 * every role the member holds. The owner holds everything.
 */

import { ADMINISTRATOR, parsePermissionBits } from './command-permissions.js';

export function memberGuildPermissions(input: {
	guildId: string;
	ownerId: string | null | undefined;
	userId: string;
	memberRoles: string[];
	guildRoles: { id: string; permissions?: unknown }[];
}): string {
	const held = new Set([input.guildId, ...input.memberRoles]);
	let bits = input.ownerId === input.userId ? ADMINISTRATOR : 0n;
	for (const role of input.guildRoles) {
		if (held.has(role.id)) bits |= parsePermissionBits(role.permissions) ?? 0n;
	}
	return bits.toString();
}
