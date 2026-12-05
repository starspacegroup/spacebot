import { json } from '@sveltejs/kit';
import { buildContext, processTemplate } from '$lib/automation/engine.js';
import { requestRename } from '$lib/automation/channel-rename.js';
import { restRenameIO } from '$lib/automation/channel-rename-rest.js';
import { log } from '$lib/log.js';

/**
 * POST: the gateway asks for a "Rename channel" action to run. The gateway has no database, and a
 * rename needs one (the original name, the two-per-ten-minutes limit), so the rename happens here.
 * Bot-authed like the other gateway routes. Body: { event, action_config }.
 */
export async function POST({ request, platform, params }: any) {
	const token = platform?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
	if (!token || request.headers.get('authorization') !== `Bot ${token}`) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	const db = platform?.env?.DB;
	if (!db) return json({ error: 'Database not available' }, { status: 500 });
	const guildId = String(params.guildId ?? '');
	if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'Bad server id' }, { status: 400 });

	let body: any;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Bad body' }, { status: 400 });
	}
	const event = body?.event;
	const config = body?.action_config ?? {};
	if (!event || typeof event !== 'object') return json({ error: 'Bad event' }, { status: 400 });

	const channelId = String(config.channel_id || event.channel_id || '');
	const mode = config.mode === 'restore' ? 'restore' : 'set';
	const name =
		mode === 'set'
			? processTemplate(
					String(config.name ?? ''),
					buildContext({ ...event, guild_id: guildId })
				)
			: null;
	try {
		const result = await requestRename({
			db,
			io: restRenameIO(token, guildId),
			guildId,
			channelId,
			mode,
			name,
		});
		return json(result);
	} catch (err: any) {
		log.error('[Automation] Rename failed:', err);
		return json({ success: false, outcome: 'failed', message: 'Rename failed' });
	}
}
