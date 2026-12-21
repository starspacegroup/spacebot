/** The agent lists the files it made (the files stay on the owner's machine). */
import { json } from '@sveltejs/kit';
import { authAgent, sessionFor } from '$lib/server/recorder-api.js';
import { addArtifacts } from '$lib/db/recorder.js';
import { autoApprove } from '$lib/server/youtube-service.js';

export async function POST({ request, params, platform, url }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const found = await sessionFor(db, agent, Number(params.sid));
	if (!found) return json({ error: 'No such session' }, { status: 404 });
	const body: any = await request.json().catch(() => null);
	if (!body || !Array.isArray(body.files))
		return json({ error: 'files is required' }, { status: 400 });
	const stored = await addArtifacts(db, found.release.guildId, found.session.id, body.files);
	// When the server chose "upload automatically", the finished videos are approved here.
	await autoApprove(db, url.origin, found.session.id).catch(() => []);
	return json({ stored });
}
