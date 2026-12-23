/** The agent reports what happened: joined, started recording, skipped someone, errors. */
import { json } from '@sveltejs/kit';
import { authAgent, sessionFor } from '$lib/server/recorder-api.js';
import { addEvents } from '$lib/db/recorder.js';

export async function POST({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const found = await sessionFor(db, agent, Number(params.sid));
	if (!found) return json({ error: 'No such session' }, { status: 404 });
	const body: any = await request.json().catch(() => null);
	if (!body || !Array.isArray(body.events))
		return json({ error: 'events is required' }, { status: 400 });
	const events = body.events.map((e: any) => ({
		type: String(e?.type ?? ''),
		userId: e?.user_id ?? null,
		at: typeof e?.at === 'string' ? e.at : undefined,
		detail: typeof e?.detail === 'string' ? e.detail : null,
	}));
	return json({ stored: await addEvents(db, found.release.guildId, found.session.id, events) });
}
