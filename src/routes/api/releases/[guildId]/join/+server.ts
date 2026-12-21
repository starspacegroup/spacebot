/**
 * The gateway reports that a member joined or moved into a voice channel; this says whether they
 * may be there. The reply always carries the guild's gated channel ids, so the gateway can skip
 * the round trip for every other channel. A "no" has already been acted on (the member was
 * disconnected and told why) by the time this answers.
 */
import { json } from '@sveltejs/kit';
import { botAuthorized, discordFor } from '$lib/server/shiritori-api.js';
import { checkMember } from '$lib/server/release-service.js';
import { log } from '$lib/log.js';

export async function POST({ request, params, platform, url }) {
	if (!botAuthorized(request, platform)) return json({ error: 'Unauthorized' }, { status: 401 });
	const db = (platform as any)?.env?.DB;
	const rest = discordFor(platform);
	if (!db || !rest) return json({ error: 'Not available' }, { status: 503 });
	let body: any;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid JSON' }, { status: 400 });
	}
	const userId = String(body?.user_id ?? '');
	const channelId = String(body?.channel_id ?? '');
	if (!/^\d{17,20}$/.test(userId) || !/^\d{17,20}$/.test(channelId))
		return json({ error: 'user_id and channel_id are required' }, { status: 400 });
	try {
		const roleIds = Array.isArray(body.role_ids) ? body.role_ids.map(String) : null;
		const result = await checkMember(
			{ db, rest, origin: url.origin },
			params.guildId,
			userId,
			channelId,
			roleIds,
			true
		);
		return json({
			allowed: result.allowed,
			verdict: result.verdict,
			gated_channel_ids: result.gatedChannelIds,
		});
	} catch (error) {
		// Fail shut would disconnect people over our own outage, so a server error is not a verdict:
		// the channel's own permissions are still closed to anyone without the role.
		log.warn(`[Release] join check failed in ${params.guildId}: ${(error as Error).message}`);
		return json({ error: 'Check failed' }, { status: 500 });
	}
}
