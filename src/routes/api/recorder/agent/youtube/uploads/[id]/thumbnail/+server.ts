/** The custom thumbnail the host chose for one of this agent's approved uploads. */
import { json } from '@sveltejs/kit';
import { authAgent } from '$lib/server/recorder-api.js';
import { loadThumb, uploadForAgent } from '$lib/db/youtube.js';
import { ACTIVE } from '$lib/youtube/status.js';

export async function GET({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const upload = await uploadForAgent(db, agent.id, agent.guildId, Number(params.id));
	if (!upload || !upload.thumbMime || !ACTIVE.includes(upload.status))
		return json({ error: 'No thumbnail' }, { status: 404 });
	const bytes = await loadThumb(db, upload.id);
	if (!bytes) return json({ error: 'No thumbnail' }, { status: 404 });
	return new Response(new Uint8Array(bytes), {
		headers: {
			'Content-Type': upload.thumbMime,
			'Cache-Control': 'no-store',
			'Content-Length': String(bytes.length),
		},
	});
}
