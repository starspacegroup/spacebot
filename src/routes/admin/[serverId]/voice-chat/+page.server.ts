import { fail, redirect } from '@sveltejs/kit';
import { hasFullAdminPermission } from '$lib/discord/guilds.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { CHANNEL_TYPES, getGuildChannels } from '$lib/db/guild-channels.js';
import { listCleanupChannels, replaceCleanupChannels } from '$lib/db/voice-chat-cleanup.js';

const VOICE_TYPES = new Set<number>([CHANNEL_TYPES.VOICE, CHANNEL_TYPES.STAGE]);

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent, params }: any) {
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	const parentData = await parent();
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, '/login');
	const isSuperAdmin = checkIsSuperAdmin(userId, platform);
	const guild = (parentData.adminGuilds || []).find((g: any) => g.id === params.serverId);
	if (!isSuperAdmin && !guild) throw redirect(302, '/admin');
	if (!isSuperAdmin && !hasFullAdminPermission(guild))
		throw redirect(302, `/admin/${params.serverId}`);

	const db = platform?.env?.DB;
	const [channels, enabled] = await Promise.all([
		getGuildChannels(db, params.serverId),
		listCleanupChannels(db, params.serverId),
	]);
	return {
		serverId: params.serverId,
		guild,
		voiceChannels: channels
			.filter((c) => VOICE_TYPES.has(c.type))
			.map((c) => ({ id: c.channelId, name: c.name, parent: c.parentName ?? null })),
		enabled,
	};
}

/** Mutations are authorized per server by authorizePageMutation (hooks) before they get here. */
export const actions = {
	save: async ({ request, cookies, platform, params }: any) => {
		const userId = cookies.get('discord_user_id');
		if (!userId) return fail(401, { success: false, message: 'Not authenticated' });
		const db = platform?.env?.DB;
		if (!db) return fail(500, { success: false, message: 'Database not available' });
		const fd = await request.formData();
		const ids = fd.getAll('channel').map(String);
		await replaceCleanupChannels(db, params.serverId, ids, userId);
		return {
			success: true,
			message: ids.length
				? 'Saved. The bot picks it up within 5 minutes, and clears past messages from people not in the channel within a few minutes.'
				: 'Saved. Cleanup is off.',
		};
	},
};
