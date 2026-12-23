/**
 * The server's brand for the agent's renderer: the normalised spec and the list of images (each
 * with the route to download it). A server that never saved a brand gets the defaults.
 */
import { json } from '@sveltejs/kit';
import { authAgent, sessionFor } from '$lib/server/recorder-api.js';
import { brandForAgent } from '$lib/db/brand.js';

export async function GET({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const found = await sessionFor(db, agent, Number(params.sid));
	if (!found) return json({ error: 'No such session' }, { status: 404 });
	const { spec, assets } = await brandForAgent(db, found.release.guildId);
	return json({
		spec,
		assets: assets.map((a) => ({
			id: a.id,
			name: a.name,
			mime: a.mime,
			bytes: a.bytes,
			url: `/api/recorder/agent/assets/${a.id}`,
		})),
	});
}
