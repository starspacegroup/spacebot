import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { FRAME_MS } from '../lib/ogg.mjs';

const require = createRequire(import.meta.url);

/**
 * A voice source for tests: nothing touches Discord. Audio is only delivered for users
 * the recorder subscribed to, exactly like the real source, so the gating is testable.
 */
export class FakeVoiceSource extends EventEmitter {
	constructor() {
		super();
		this.subscribed = new Set();
		this.started = false;
		this.channelId = '';
		/** Packets the source received for users that were never subscribed (must stay unheard). */
		this.unheard = 0;
	}

	/** @param {string} channelId */
	async start(channelId) {
		this.started = true;
		this.channelId = channelId;
	}

	async stop() {
		this.started = false;
		this.subscribed.clear();
	}

	/** @param {string} userId */
	subscribe(userId) {
		this.subscribed.add(userId);
	}

	/** @param {string} userId */
	unsubscribe(userId) {
		this.subscribed.delete(userId);
	}

	/**
	 * Someone starts talking.
	 * @param {string} userId
	 */
	speaking(userId) {
		this.emit('speaker', { userId });
	}

	/**
	 * @param {string} userId
	 * @param {Buffer} packet
	 * @param {number} at epoch ms
	 */
	packet(userId, packet, at) {
		if (!this.subscribed.has(userId)) {
			this.unheard++;
			return;
		}
		this.emit('packet', { userId, packet, at });
	}

	/** @param {number} count */
	members(count) {
		this.emit('members', { count });
	}

	/**
	 * Feed `ms` of a tone as consecutive packets starting at `at`.
	 * @param {string} userId
	 * @param {{ at: number, ms: number, freq?: number }} opts
	 */
	talk(userId, { at, ms, freq = 440 }) {
		const packets = tonePackets(freq, Math.round(ms / FRAME_MS));
		packets.forEach((p, i) => this.packet(userId, p, at + i * FRAME_MS));
	}
}

/** @type {any} */
let opusModule;

/**
 * Real Opus packets: a stereo sine tone encoded with opusscript.
 * @param {number} freq
 * @param {number} frames number of 20 ms packets
 * @param {number} [amplitude] 0..1
 */
export function tonePackets(freq, frames, amplitude = 0.4) {
	opusModule ??= require('opusscript');
	const enc = new opusModule(48000, 2, opusModule.Application.AUDIO);
	const out = [];
	const pcm = Buffer.alloc(960 * 2 * 2);
	let phase = 0;
	for (let f = 0; f < frames; f++) {
		for (let i = 0; i < 960; i++) {
			const v = Math.round(Math.sin(phase) * amplitude * 32767);
			phase += (2 * Math.PI * freq) / 48000;
			pcm.writeInt16LE(v, i * 4);
			pcm.writeInt16LE(v, i * 4 + 2);
		}
		out.push(Buffer.from(enc.encode(pcm, 960)));
	}
	enc.delete?.();
	return out;
}
