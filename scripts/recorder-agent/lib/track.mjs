import { OggOpusWriter, SILENCE_FRAME, FRAME_MS } from './ogg.mjs';

/** Gaps shorter than this between packets belong to the same speaking interval. */
export const INTERVAL_MERGE_GAP_MS = 600;

/**
 * A packet that is only Discord's end-of-speech marker is not speech.
 * @param {Buffer} packet */
export function isSilencePacket(packet) {
	return packet.length <= 3 && packet[0] === SILENCE_FRAME[0] && packet[1] === 0xff;
}

/** Collects speaking intervals (ms on the session timeline) from packet arrival times. */
export class IntervalTracker {
	constructor(mergeGapMs = INTERVAL_MERGE_GAP_MS) {
		this.mergeGapMs = mergeGapMs;
		/** @type {Array<[number, number]>} */
		this.intervals = [];
	}

	/** @param {number} atMs arrival of a packet, ms since session start */
	add(atMs) {
		const end = atMs + FRAME_MS;
		const last = this.intervals[this.intervals.length - 1];
		if (last && atMs - last[1] < this.mergeGapMs) {
			if (end > last[1]) last[1] = end;
		} else {
			this.intervals.push([atMs, end]);
		}
	}

	/** Intervals as whole milliseconds, ready for the manifest. */
	list() {
		return this.intervals.map(([a, b]) => [Math.round(a), Math.round(b)]);
	}
}

/**
 * One speaker's track on the continuous session timeline. Packets are written where they
 * arrived; gaps are filled with Opus silence, so every track starts at session t=0 and ends
 * at the same length.
 */
export class TrackWriter {
	/** @param {string} path */
	constructor(path) {
		this.path = path;
		this.writer = new OggOpusWriter(path);
		this.intervals = new IntervalTracker();
		this.packets = 0;
		this.closed = false;
	}

	/** Frames written so far (20 ms each). */
	get frames() {
		return this.writer.frames;
	}

	/**
	 * @param {Buffer} packet Opus packet from the speaker
	 * @param {number} atMs arrival time in ms since session start
	 */
	push(packet, atMs) {
		if (this.closed) return;
		this.fillTo(atMs);
		this.writer.writePacket(packet);
		this.packets++;
		if (!isSilencePacket(packet)) this.intervals.add(Math.max(0, atMs));
	}

	/**
	 * Write silence so the track covers the timeline up to `ms`.
	 * @param {number} ms
	 */
	fillTo(ms) {
		if (this.closed) return;
		const target = Math.floor(ms / FRAME_MS);
		while (this.writer.frames < target) this.writer.writePacket(SILENCE_FRAME);
	}

	/** @param {number} durationMs length of the whole session */
	close(durationMs) {
		if (this.closed) return;
		const target = Math.ceil(durationMs / FRAME_MS);
		while (this.writer.frames < target) this.writer.writePacket(SILENCE_FRAME);
		this.writer.close();
		this.closed = true;
	}
}
