/**
 * Hosted transcription for owners who chose it: the agent sends one speaker's audio, this returns
 * words with times (Workers AI Whisper). Nothing is stored. The audio is only sent for sessions of
 * a release that covers recording and names transcribe_provider "spacebot".
 *
 * Not yet run against the live model; see docs/release-rooms.md.
 */
import { json } from '@sveltejs/kit';
import { authAgent, sessionFor } from '$lib/server/recorder-api.js';
import { getEnv } from '$lib/env.js';
import { LANGUAGES } from '$lib/releases/engine.js';

const MAX_BYTES = 25 * 1024 * 1024;
const MODEL = '@cf/openai/whisper-large-v3-turbo';

function toBase64(bytes: Uint8Array) {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

export async function POST({ request, params, platform, url }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const found = await sessionFor(db, agent, Number(params.sid));
	if (!found) return json({ error: 'No such session' }, { status: 404 });
	if (!found.release.coversRecording || found.release.transcribeProvider !== 'spacebot')
		return json(
			{ error: 'Hosted transcription is not turned on for this release' },
			{ status: 403 }
		);
	const accountId = getEnv('CLOUDFLARE_ACCOUNT_ID', platform);
	const token = getEnv('CLOUDFLARE_AI_TOKEN', platform);
	if (!accountId || !token)
		return json({ error: 'Transcription is not configured' }, { status: 503 });
	const audio = new Uint8Array(await request.arrayBuffer());
	if (!audio.length) return json({ error: 'No audio' }, { status: 400 });
	if (audio.length > MAX_BYTES)
		return json({ error: 'Send the track in pieces under 25 MB' }, { status: 413 });
	const language = url.searchParams.get('language') ?? found.release.language;
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				audio: toBase64(audio),
				...((LANGUAGES as readonly string[]).includes(language) ? { language } : {}),
			}),
		}
	);
	if (!res.ok) return json({ error: `Transcription failed (${res.status})` }, { status: 502 });
	const out: any = (await res.json().catch(() => null))?.result ?? {};
	const words = Array.isArray(out.words)
		? out.words.map((w: any) => ({
				word: String(w.word ?? '').trim(),
				start: Number(w.start),
				end: Number(w.end),
			}))
		: (out.segments ?? []).flatMap((s: any) =>
				Array.isArray(s.words)
					? s.words.map((w: any) => ({
							word: String(w.word ?? '').trim(),
							start: Number(w.start),
							end: Number(w.end),
						}))
					: []
			);
	return json({ words: words.filter((w: any) => w.word), text: String(out.text ?? '') });
}
