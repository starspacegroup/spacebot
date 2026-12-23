/** The recorder agent asks what to do. Doubles as its heartbeat. */
import { json } from '@sveltejs/kit';
import { authAgent, beat } from '$lib/server/recorder-api.js';
import { takeJobs } from '$lib/db/recorder.js';
import { getSession } from '$lib/db/releases.js';

export async function GET({ request, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	await beat(request, db, agent);
	const jobs = [];
	for (const j of await takeJobs(db, agent.id)) {
		const session = await getSession(db, j.sessionId);
		jobs.push({
			id: j.id,
			type: j.type,
			session_id: j.sessionId,
			guild_id: j.guildId,
			channel_id: j.payload.channel_id ?? null,
			title: j.payload.title ?? session?.title ?? '',
			settings: j.payload.settings ?? {},
		});
	}
	return json({ agent: { id: agent.id, name: agent.name }, jobs });
}
