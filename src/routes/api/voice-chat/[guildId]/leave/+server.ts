/**
 * The gateway asks this when a member leaves a voice channel: does this server clear that
 * channel's chat on leave? The gateway has no database, so it caches the id list from the reply
 * and only asks again when the cache is old.
 */

import { json } from '@sveltejs/kit';
import { listCleanupChannels } from '$lib/db/voice-chat-cleanup.js';

export async function POST({ request, params, platform }) {
	const token = (platform as any)?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
	if (!token || request.headers.get('Authorization') !== `Bot ${token}`) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database not available' }, { status: 503 });
	const channelIds = await listCleanupChannels(db, params.guildId);
	return json({ channel_ids: channelIds });
}
