/** The agent reports one upload: progress, processing, done (with the video id), failed or cancelled. */
import { json } from '@sveltejs/kit';
import { authAgent } from '$lib/server/recorder-api.js';
import { applyAgentStatus } from '$lib/db/youtube.js';
import { AGENT_STATUSES, type UploadStatus } from '$lib/youtube/status.js';
import { audit } from '$lib/db/releases.js';
import { getUpload } from '$lib/db/youtube.js';

export async function POST({ request, params, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const body: any = await request.json().catch(() => null);
	if (!body || !(AGENT_STATUSES as readonly string[]).includes(body.status))
		return json(
			{ error: `status must be one of ${AGENT_STATUSES.join(', ')}` },
			{ status: 400 }
		);
	const id = Number(params.id);
	const res = await applyAgentStatus(db, agent.id, agent.guildId, id, {
		status: body.status as UploadStatus,
		bytesSent: body.bytes_sent,
		bytesTotal: body.bytes_total,
		videoId: typeof body.video_id === 'string' ? body.video_id : undefined,
		error: typeof body.error === 'string' ? body.error : undefined,
	});
	if (!res.ok) {
		const bad = res as { error: string; code: number };
		return json({ error: bad.error }, { status: bad.code });
	}
	if (res.changed && ['done', 'failed', 'cancelled'].includes(body.status)) {
		const row = await getUpload(db, agent.guildId, id);
		await audit(db, {
			guildId: agent.guildId,
			releaseId: row?.releaseId ?? null,
			action: `youtube_upload_${body.status}`,
			detail: `upload ${id}${row?.videoId ? ` video ${row.videoId}` : ''}${row?.error ? `: ${row.error}` : ''}`,
		});
	}
	return json({ ok: true, cancel: res.cancel }, { headers: { 'Cache-Control': 'no-store' } });
}
