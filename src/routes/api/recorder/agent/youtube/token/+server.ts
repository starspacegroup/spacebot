/**
 * The agent asks for a short-lived YouTube access token for ONE approved upload of its own server.
 * The reply holds the access token and its expiry only; the refresh token never leaves the server.
 * The video itself goes from the agent to YouTube, never through here.
 */
import { json } from '@sveltejs/kit';
import { authAgent } from '$lib/server/recorder-api.js';
import { getConnection, uploadForAgent } from '$lib/db/youtube.js';
import { NeedsReconnect, accessTokenFor, youtubeEnv } from '$lib/server/youtube-service.js';
import { ACTIVE } from '$lib/youtube/status.js';
import { GoogleError } from '$lib/youtube/google.js';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(event) {
	const { request, platform, url } = event;
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const body: any = await request.json().catch(() => null);
	const uploadId = Number(body?.upload_id);
	// Another server's upload, another agent's, or none at all: all the same answer.
	const upload = await uploadForAgent(db, agent.id, agent.guildId, uploadId);
	if (!upload) return json({ error: 'No such upload' }, { status: 404, headers: noStore });
	if (!ACTIVE.includes(upload.status) || upload.cancelRequested)
		return json({ error: 'This upload is not running.' }, { status: 409, headers: noStore });
	const env = youtubeEnv(platform, url.origin);
	if (!env.ok)
		return json(
			{ error: 'YouTube is not set up on this SpaceBot.' },
			{ status: 503, headers: noStore }
		);
	const connection = await getConnection(db, agent.guildId, upload.connectionId);
	if (!connection)
		return json({ error: 'The channel was disconnected.' }, { status: 409, headers: noStore });
	try {
		const t = await accessTokenFor(
			{ db, key: env.key, google: env.google, fetch: event.fetch ?? fetch },
			connection
		);
		return json(
			{
				access_token: t.token,
				expires_at: t.expiresAt,
				expires_in: Math.max(0, t.expiresAt - Math.floor(Date.now() / 1000)),
			},
			{ headers: noStore }
		);
	} catch (error) {
		if (error instanceof NeedsReconnect)
			return json(
				{
					error: 'The channel must be connected again by an administrator.',
					code: 'needs_reconnect',
				},
				{ status: 409, headers: noStore }
			);
		const reason = error instanceof GoogleError ? error.reason : 'unknown';
		return json(
			{ error: `Google would not give a token (${reason}).` },
			{ status: 502, headers: noStore }
		);
	}
}
