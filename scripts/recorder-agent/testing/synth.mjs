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
