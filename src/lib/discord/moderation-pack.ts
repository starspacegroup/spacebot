/**
 * The moderation commands a server can add with one click.
 *
 * They are ordinary custom commands, created switched off, so the owner decides
 * which to turn on and can edit the name, wording, permission and role rules like
 * any other command. Each needs Discord's own permission as its default, and the
 * bot needs the same permission to carry it out.
 */
import { createCommand } from '../db/commands.js';

const KICK_MEMBERS = '2';
const BAN_MEMBERS = '4';
const MODERATE_MEMBERS = '1099511627776';

const userOption = (description: string) => ({
	name: 'user',
	description,
	type: 6,
	required: true,
});
const reasonOption = {
	name: 'reason',
	description: 'Why (shown in the server audit log)',
	type: 3,
	required: false,
};

export const MODERATION_PACK = [
	{
		key: 'warn',
		name: 'warn',
		description: 'Record a warning against a member',
		options: [
			userOption('Who to warn'),
			{ name: 'reason', description: 'What it is for', type: 3, required: true },
		],
		action_type: 'WARN_MEMBER',
		action_config: { target_user: 'option:user', reason: '{option.reason}' },
		response_content: 'Warning recorded for <@{option.user}>: {option.reason}',
		default_member_permissions: MODERATE_MEMBERS,
		// Said in the channel, so the member sees it. The others reply privately.
		ephemeral: false,
	},
	{
		key: 'kick',
		name: 'kick',
		description: 'Kick a member from the server',
		options: [userOption('Who to kick'), reasonOption],
		action_type: 'KICK_MEMBER',
		action_config: { target_user: 'option:user', reason: '{option.reason}' },
		response_content: 'Kicked <@{option.user}>.',
		default_member_permissions: KICK_MEMBERS,
	},
	{
		key: 'ban',
		name: 'ban',
		description: 'Ban a member from the server',
		options: [
			userOption('Who to ban'),
			reasonOption,
			{
				name: 'delete_days',
				description: 'Days of their messages to delete (0 to 7)',
				type: 4,
				required: false,
				min_value: 0,
				max_value: 7,
			},
		],
		action_type: 'BAN_MEMBER',
		action_config: {
			target_user: 'option:user',
			reason: '{option.reason}',
			delete_days: 'option:delete_days',
		},
		response_content: 'Banned <@{option.user}>.',
		default_member_permissions: BAN_MEMBERS,
	},
	{
		key: 'unban',
		name: 'unban',
		description: 'Lift a ban so someone can rejoin',
		options: [userOption('Who to unban'), reasonOption],
		action_type: 'UNBAN_MEMBER',
		action_config: { target_user: 'option:user', reason: '{option.reason}' },
		response_content: 'Unbanned <@{option.user}>.',
		default_member_permissions: BAN_MEMBERS,
	},
	{
		key: 'timeout',
		name: 'timeout',
		description: 'Time a member out so they cannot talk or join voice',
		options: [
			userOption('Who to time out'),
			{
				name: 'minutes',
				description: 'How long, in minutes',
				type: 4,
				required: true,
				min_value: 1,
				max_value: 40320,
			},
			reasonOption,
		],
		action_type: 'TIMEOUT_MEMBER',
		action_config: {
			target_user: 'option:user',
			duration_minutes: 'option:minutes',
			reason: '{option.reason}',
		},
		response_content: 'Timed out <@{option.user}> for {option.minutes} minutes.',
		default_member_permissions: MODERATE_MEMBERS,
	},
	{
		key: 'untimeout',
		name: 'untimeout',
		description: 'End a member’s timeout early',
		options: [userOption('Who to release'), reasonOption],
		action_type: 'TIMEOUT_MEMBER',
		// A duration of 0 clears the timeout.
		action_config: {
			target_user: 'option:user',
			duration_minutes: 0,
			reason: '{option.reason}',
		},
		response_content: 'Ended the timeout for <@{option.user}>.',
		default_member_permissions: MODERATE_MEMBERS,
	},
] as const;

/**
 * Add the pack to a server, switched off. Commands whose name the server already
 * uses are left alone, so running it twice is harmless.
 */
export async function installModerationPack(db: any, guildId: string, userId: string | null) {
	const added: string[] = [];
	const skipped: string[] = [];
	for (const def of MODERATION_PACK) {
		const existing = await db
			.prepare('SELECT 1 FROM commands WHERE guild_id = ? AND source_template_key = ?')
			.bind(guildId, `moderation:${def.key}`)
			.first();
		if (existing) {
			skipped.push(def.name);
			continue;
		}
		const result = await createCommand(db, {
			guild_id: guildId,
			name: def.name,
			description: def.description,
			enabled: false,
			options: def.options,
			ephemeral: (def as any).ephemeral ?? true,
			action_type: def.action_type,
			action_config: def.action_config,
			response_type: 'message',
			response_content: def.response_content,
			default_member_permissions: def.default_member_permissions,
			created_by: userId,
			source_template_key: `moderation:${def.key}`,
		});
		(result.success ? added : skipped).push(def.name);
	}
	return { added, skipped };
}
