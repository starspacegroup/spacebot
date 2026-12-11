/**
 * Who may moderate whom. The decision is the proved Dafny core (dafny/ModerationGate.dfy,
 * compiled to ./generated/moderation-gate-core.js). This wrapper reads the server's roles and
 * owner, works out the moderator's permissions, and turns the verdict into a message.
 *
 * Why it exists: SpaceBot acts with its own, usually high, role. Without this check a member
 * who may only manage the server, or a lower-ranked moderator, could ban or kick someone
 * above them by asking the bot.
 */
import BigNumber from 'bignumber.js';
import { ModerationGateCore } from './generated/moderation-gate-core.js';

const core = ModerationGateCore.__default;

const ADMINISTRATOR = 1n << 3n;
const KICK_MEMBERS = 1n << 1n;
const BAN_MEMBERS = 1n << 2n;
const MODERATE_MEMBERS = 1n << 40n;

export type GateAction = 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban' | 'warn';

/** The Discord permission each action needs. */
export const REQUIRED_PERMISSION: Record<GateAction, bigint> = {
	timeout: MODERATE_MEMBERS,
	untimeout: MODERATE_MEMBERS,
	warn: MODERATE_MEMBERS,
	kick: KICK_MEMBERS,
	ban: BAN_MEMBERS,
	unban: BAN_MEMBERS,
};

export interface GateRole {
	id: string;
	permissions: string;
	position: number;
}

const big = (n: number) => new BigNumber(n);

/** A member's permissions in the server: the owner and Administrator have all of them. */
export function permissionsOf(
	userId: string,
	ownerId: string,
	guildId: string,
	roles: GateRole[],
	memberRoleIds: string[]
): bigint {
	if (userId === ownerId) return ~0n;
	let bits = 0n;
	const mine = new Set([guildId, ...memberRoleIds]); // the @everyone role has the guild's id
	for (const role of roles) {
		if (!mine.has(role.id)) continue;
		try {
			bits |= BigInt(role.permissions || '0');
		} catch {
			// A role with a malformed value grants nothing.
		}
	}
	return (bits & ADMINISTRATOR) !== 0n ? ~0n : bits;
}

/** The position of someone's highest role (0 when they have only @everyone). */
export function topPosition(roles: GateRole[], memberRoleIds: string[]): number {
	const mine = new Set(memberRoleIds);
	let top = 0;
	for (const role of roles) if (mine.has(role.id) && role.position > top) top = role.position;
	return top;
}

export interface GateInput {
	action: GateAction;
	/** A platform superadmin acting from the dashboard. */
	bypass: boolean;
	moderatorId: string;
	targetId: string;
	ownerId: string;
	guildId: string;
	roles: GateRole[];
	moderatorRoleIds: string[];
	/** Null when the target is not in the server (a ban, or someone who left). */
	targetRoleIds: string[] | null;
	/**
	 * A server's own command rules already decided who may run the command, so only the
	 * owner and rank checks apply. The dashboard never sets this.
	 */
	trustPermission?: boolean;
}

const MESSAGE = {
	TargetIsOwner: 'Nobody can moderate the server owner.',
	MissingPermission: 'You do not have the Discord permission for that in this server.',
	NotAboveTarget: 'Their highest role is the same as or above yours.',
} as const;

export function mayModerate(i: GateInput): { ok: true } | { ok: false; error: string } {
	const needed = REQUIRED_PERMISSION[i.action];
	const modPerms = permissionsOf(
		i.moderatorId,
		i.ownerId,
		i.guildId,
		i.roles,
		i.moderatorRoleIds
	);
	// Lifting a ban is not about rank: the person is not in the server.
	const targetTop =
		i.action === 'unban' ? -1 : i.targetRoleIds ? topPosition(i.roles, i.targetRoleIds) : -1;

	const v = core.Decide(
		i.bypass,
		i.moderatorId === i.ownerId,
		i.trustPermission === true || (modPerms & needed) === needed,
		big(topPosition(i.roles, i.moderatorRoleIds)),
		big(targetTop),
		i.targetId === i.ownerId
	);
	if (v.is_Allowed) return { ok: true };
	if (v.is_TargetIsOwner) return { ok: false, error: MESSAGE.TargetIsOwner };
	if (v.is_MissingPermission) return { ok: false, error: MESSAGE.MissingPermission };
	return { ok: false, error: MESSAGE.NotAboveTarget };
}

/**
 * The facts the gate needs, from Discord. `rest` is a client from `createDiscordRestClient`.
 * A member who is not in the server (404) has no roles.
 */
export async function loadGateFacts(
	rest: any,
	guildId: string,
	moderatorId: string,
	targetId: string,
	knownModeratorRoleIds?: string[]
) {
	const guild = await rest.guilds.fetch(guildId);
	const roleIds = async (userId: string): Promise<string[] | null> => {
		try {
			const m = await rest.members.fetch(guildId, userId);
			return Array.isArray(m?.roles) ? m.roles.map(String) : [];
		} catch (error: any) {
			if (error?.status === 404) return null;
			throw error;
		}
	};
	const [moderatorRoleIds, targetRoleIds] = await Promise.all([
		knownModeratorRoleIds ? Promise.resolve(knownModeratorRoleIds) : roleIds(moderatorId),
		roleIds(targetId),
	]);
	return {
		ownerId: String(guild.owner_id ?? ''),
		roles: ((guild.roles ?? []) as any[]).map((r) => ({
			id: String(r.id),
			permissions: String(r.permissions ?? '0'),
			position: Number(r.position) || 0,
		})) as GateRole[],
		moderatorRoleIds: moderatorRoleIds ?? [],
		targetRoleIds,
	};
}
