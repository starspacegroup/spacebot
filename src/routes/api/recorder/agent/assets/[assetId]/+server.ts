/** One brand image's bytes for the agent. Another server's image is a 404, not a 403. */
import { json } from '@sveltejs/kit';
import { authAgent } from '$lib/server/recorder-api.js';
import { getAsset } from '$lib/db/brand.js';
import { imageResponse } from '$lib/server/brand-image.js';
import { isId } from '$lib/releases/brand.js';

export async function GET({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	if (!isId(params.assetId)) return json({ error: 'Not found' }, { status: 404 });
	const asset = await getAsset(db, agent.guildId, params.assetId);
	if (!asset) return json({ error: 'Not found' }, { status: 404 });
	return imageResponse(asset, 'private, max-age=3600');
}
