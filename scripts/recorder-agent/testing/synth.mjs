import fs from 'node:fs';
import path from 'node:path';
import { TrackWriter } from '../lib/track.mjs';
import { tonePackets } from './fake-voice.mjs';
import { FRAME_MS } from '../lib/ogg.mjs';

/**
 * Write a real Ogg Opus track made of sine bursts on a silent timeline.
 * @param {string} file
 * @param {{ durationMs: number, bursts: Array<[number, number]>, freq: number }} opts bursts are [startMs, endMs]
 * @returns {Array<[number, number]>} the speaking intervals the tracker saw
 */
export function writeSyntheticTrack(file, { durationMs, bursts, freq }) {
	const track = new TrackWriter(file);
	for (const [a, b] of bursts) {
		const packets = tonePackets(freq, Math.round((b - a) / FRAME_MS));
		packets.forEach((p, i) => track.push(p, a + i * FRAME_MS));
	}
	track.close(durationMs);
	return /** @type {Array<[number, number]>} */ (track.intervals.list());
}

/**
 * Build a session directory with real tracks and a manifest, as the recorder would leave it.
 * @param {string} dir
 * @param {{
 *   durationMs: number,
 *   title?: string,
 *   speakers: Array<{ user_id: string, name: string, freq: number, bursts: Array<[number, number]>, avatar_url?: string | null }>,
 * }} opts
 */
export function buildSyntheticSession(dir, { durationMs, title = 'Synthetic session', speakers }) {
	fs.mkdirSync(path.join(dir, 'tracks'), { recursive: true });
	const entries = speakers.map((s) => ({
		user_id: s.user_id,
		name: s.name,
		avatar_url: s.avatar_url ?? null,
		track: `tracks/${s.user_id}.ogg`,
		intervals: writeSyntheticTrack(path.join(dir, 'tracks', `${s.user_id}.ogg`), {
			durationMs,
			bursts: s.bursts,
			freq: s.freq,
		}),
		skipped: false,
	}));
	const manifest = {
		session_id: 'synthetic',
		guild_id: 'g1',
		channel_id: 'c1',
		title,
		started_at: '2026-12-01T18:00:00.000Z',
		ended_at: new Date(Date.parse('2026-12-01T18:00:00.000Z') + durationMs).toISOString(),
		duration_ms: durationMs,
		speakers: entries,
		skipped: [],
		consent: {
			release_version_ids: ['rv-1'],
			cleared_user_ids: entries.map((e) => e.user_id),
			roster_fetched_at: null,
		},
	};
	fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, '\t'));
	return manifest;
}
