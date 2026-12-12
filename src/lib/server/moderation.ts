/**
 * Moderator actions from the dashboard: timeout, end a timeout, kick, ban, unban.
 *
 * `validateModeration` is the pure part (what may be asked, and of whom);
 * `performModeration` sends it to Discord.
 */

import { attributeReason } from './moderation-log.js';

export const MOD_ACTIONS = ['warn', 'timeout', 'untimeout', 'kick', 'ban', 'unban'] as const;
export type ModAction = (typeof MOD_ACTIONS)[number];

export type ModRequest = {
	action: ModAction;
	userId: string;
	reason: string;
	minutes: number;
	deleteDays: number;
};

const MAX_REASON = 400;
/** Discord's limit on a timeout: 28 days. */
export const MAX_TIMEOUT_MINUTES = 40320;

export function validateModeration(
	body: any,
	moderatorId: string
): { ok: true; value: ModRequest } | { ok: false; error: string } {
	const action = body?.action;
	if (!MOD_ACTIONS.includes(action)) return { ok: false, error: 'Unknown action' };

	const userId = String(body?.user_id ?? '');
	if (!/^\d{17,20}$/.test(userId)) return { ok: false, error: 'Invalid member id' };
	if (userId === moderatorId) return { ok: false, error: 'You cannot do that to yourself' };

	const reason = String(body?.reason ?? '')
		.trim()
		.slice(0, MAX_REASON);

	if (action === 'warn' && !reason) return { ok: false, error: 'A warning needs a reason' };

	let minutes = 0;
	if (action === 'timeout') {
		minutes = Number(body?.minutes);
		if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TIMEOUT_MINUTES) {
			return { ok: false, error: `A timeout is 1 to ${MAX_TIMEOUT_MINUTES} minutes` };
		}
	}

	let deleteDays = 0;
	if (action === 'ban' && body?.delete_days !== undefined && body?.delete_days !== '') {
		deleteDays = Number(body.delete_days);
		if (!Number.isInteger(deleteDays) || deleteDays < 0 || deleteDays > 7) {
			return { ok: false, error: 'Message history to delete is 0 to 7 days' };
		}
	}

	return { ok: true, value: { action, userId, reason, minutes, deleteDays } };
}

/** What Discord's refusal means to a moderator. */
export function explainDiscordError(error: any): { status: number; message: string } {
	const status = Number(error?.status) || 500;
	if (status === 403)
		return {
			status: 403,
			message:
				"SpaceBot can't do that to this member. It needs the matching permission, and its role must be above theirs.",
		};
	if (status === 404)
		return { status: 404, message: 'Discord does not have that member here (or that ban).' };
	if (status === 429)
		return { status: 429, message: 'Discord says slow down. Try again shortly.' };
	return { status: 502, message: error?.message || 'Discord refused the request.' };
}

/** `rest` is a client from `createDiscordRestClient`. `byName` goes in the audit-log reason. */
export async function performModeration(
	rest: any,
	guildId: string,
	req: ModRequest,
	byName: string | null = null
) {
	// The audit log shows the bot, so the reason says who asked.
	const reason = attributeReason(req.reason, byName);
	switch (req.action) {
		case 'warn':
			// Kept in our own database; nothing is sent to Discord.
			return null;
		case 'timeout':
			return rest.members.timeout(guildId, req.userId, req.minutes, reason);
		case 'untimeout':
			return rest.members.timeout(guildId, req.userId, 0, reason);
		case 'kick':
			return rest.members.kick(guildId, req.userId, reason);
		case 'ban':
			return rest.bans.add(guildId, req.userId, {
				reason,
				deleteMessageSeconds: req.deleteDays * 86400,
			});
		case 'unban':
			return rest.bans.remove(guildId, req.userId, reason);
	}
}
