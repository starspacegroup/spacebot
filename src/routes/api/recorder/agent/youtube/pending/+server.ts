/** The agent asks which approved YouTube uploads it should run. Nothing is listed that a host has not approved. */
import { json } from '@sveltejs/kit';
import { authAgent, beat } from '$lib/server/recorder-api.js';
import { pendingFor } from '$lib/db/youtube.js';
import { uploadPayload } from '$lib/server/youtube-payload.js';

export async function GET({ request, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	await beat(request, db, agent);
	const rows = await pendingFor(db, agent.id, agent.guildId);
	return json({ uploads: rows.map(uploadPayload) }, { headers: { 'Cache-Control': 'no-store' } });
}
