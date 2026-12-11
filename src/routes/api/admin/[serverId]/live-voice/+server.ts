import { json } from '@sveltejs/kit';
import { getLiveVoiceChannels } from '$lib/db/live-voice.js';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';

export async function GET({ params, cookies, platform }) {
	const { serverId } = params;

	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 503 });
	}

	const userId = cookies.get('discord_user_id');
	const accessToken = cookies.get('discord_access_token');

	if (!userId || !accessToken) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const snapshot = await getLiveVoiceChannels(db, serverId);

	return json(snapshot, {
		headers: {
			'cache-control': 'no-store',
		},
	});
}
