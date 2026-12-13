/** The agent reports a job running, done or failed. */
import { json } from '@sveltejs/kit';
import { authAgent } from '$lib/server/recorder-api.js';
import { setJobStatus } from '$lib/db/recorder.js';

export async function POST({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const body: any = await request.json().catch(() => null);
	if (!body || !['running', 'done', 'failed'].includes(body.status))
		return json({ error: 'status must be running, done or failed' }, { status: 400 });
	const ok = await setJobStatus(
		db,
		agent.id,
		Number(params.id),
		body.status,
		typeof body.detail === 'string' ? body.detail : null
	);
	return ok ? json({ ok: true }) : json({ error: 'No such job' }, { status: 404 });
}
