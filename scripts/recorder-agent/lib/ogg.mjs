import fs from 'node:fs';
import crypto from 'node:crypto';

// A small streaming Ogg Opus muxer (RFC 3533 pages, RFC 7845 Opus mapping). Opus packets go
// straight to disk in pages of at most ~1 second, so memory stays flat for any session length.

export const SAMPLE_RATE = 48000;
export const FRAME_SAMPLES = 960; // 20 ms at 48 kHz
export const FRAME_MS = 20;
/** A 20 ms Opus frame of silence: CELT fullband, mono, one frame (RFC 6716 TOC byte 0xF8). */
export const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const PRE_SKIP = 312;
const PACKETS_PER_PAGE = 50;

/** CRC-32 with the Ogg polynomial: MSB first, no reflection, init 0, no final xor. */
const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let r = i << 24;
		for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
		table[i] = r >>> 0;
	}
	return table;
})();

/** @param {Uint8Array} buf */
export function oggCrc(buf) {
	let crc = 0;
	for (let i = 0; i < buf.length; i++) {
		crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
	}
	return crc >>> 0;
}

export const FLAG_BOS = 0x02;
export const FLAG_EOS = 0x04;

/**
 * Build one Ogg page holding whole packets.
 * @param {{ flags: number, granule: bigint, serial: number, sequence: number, packets: Buffer[] }} page
 */
export function buildPage({ flags, granule, serial, sequence, packets }) {
	/** @type {number[]} */
	const lacing = [];
	for (const p of packets) {
		let left = p.length;
		while (left >= 255) {
			lacing.push(255);
			left -= 255;
		}
		lacing.push(left);
	}
	if (lacing.length > 255) throw new Error('Ogg page holds more than 255 segments');
	const body = Buffer.concat(packets);
	const header = Buffer.alloc(27 + lacing.length);
	header.write('OggS', 0, 'latin1');
	header[4] = 0; // stream structure version
	header[5] = flags;
	header.writeBigUInt64LE(BigInt.asUintN(64, granule), 6);
	header.writeUInt32LE(serial >>> 0, 14);
	header.writeUInt32LE(sequence >>> 0, 18);
	header.writeUInt32LE(0, 22); // CRC placeholder
	header[26] = lacing.length;
	for (let i = 0; i < lacing.length; i++) header[27 + i] = lacing[i];
	const page = Buffer.concat([header, body]);
	page.writeUInt32LE(oggCrc(page), 22);
	return page;
}

/** @param {{ channels: number, preSkip: number, inputRate: number }} o */
export function opusHead({ channels, preSkip, inputRate }) {
	const head = Buffer.alloc(19);
	head.write('OpusHead', 0, 'latin1');
	head[8] = 1; // version
	head[9] = channels;
	head.writeUInt16LE(preSkip, 10);
	head.writeUInt32LE(inputRate, 12);
	head.writeInt16LE(0, 16); // output gain
	head[18] = 0; // channel mapping family 0
	return head;
}

/** @param {string} vendor */
export function opusTags(vendor) {
	const v = Buffer.from(vendor, 'utf8');
	const tags = Buffer.alloc(8 + 4 + v.length + 4);
	tags.write('OpusTags', 0, 'latin1');
	tags.writeUInt32LE(v.length, 8);
	v.copy(tags, 12);
	tags.writeUInt32LE(0, 12 + v.length); // no user comments
	return tags;
}

/** Writes an Ogg Opus stream to a file, one page per ~1 s of audio. */
export class OggOpusWriter {
	/**
	 * @param {string} path
	 * @param {{ channels?: number, serial?: number, vendor?: string, packetsPerPage?: number }} [options]
	 */
	constructor(path, options = {}) {
		this.path = path;
		this.serial = options.serial ?? crypto.randomBytes(4).readUInt32LE(0);
		this.packetsPerPage = options.packetsPerPage ?? PACKETS_PER_PAGE;
		this.fd = fs.openSync(path, 'w');
		this.sequence = 0;
		this.samples = 0n; // samples written to finished pages plus pending ones
		/** @type {Buffer[]} */
		this.pending = [];
		this.pendingSegments = 0;
		this.closed = false;
		this.writeRaw(
			buildPage({
				flags: FLAG_BOS,
				granule: 0n,
				serial: this.serial,
				sequence: this.sequence++,
				packets: [
					opusHead({
						channels: options.channels ?? 2,
						preSkip: PRE_SKIP,
						inputRate: SAMPLE_RATE,
					}),
				],
			})
		);
		this.writeRaw(
			buildPage({
				flags: 0,
				granule: 0n,
				serial: this.serial,
				sequence: this.sequence++,
				packets: [opusTags(options.vendor ?? 'spacebot-recorder')],
			})
		);
	}

	/** @param {Buffer} page */
	writeRaw(page) {
		let off = 0;
		while (off < page.length) off += fs.writeSync(this.fd, page, off, page.length - off);
	}

	/** Number of 20 ms frames written so far. */
	get frames() {
		return Number(this.samples / BigInt(FRAME_SAMPLES));
	}

	/**
	 * @param {Buffer} packet one Opus packet
	 * @param {number} [samples] samples per channel the packet decodes to (960 = 20 ms)
	 */
	writePacket(packet, samples = FRAME_SAMPLES) {
		if (this.closed) throw new Error('Ogg writer is closed');
		const segments = Math.floor(packet.length / 255) + 1;
		// A page is only written when the next packet arrives, so close() always has an EOS page to write.
		if (this.pending.length >= this.packetsPerPage || this.pendingSegments + segments > 255) {
			this.flush(0);
		}
		this.pending.push(packet);
		this.pendingSegments += segments;
		this.samples += BigInt(samples);
	}

	/** @param {number} flags */
	flush(flags) {
		this.writeRaw(
			buildPage({
				flags,
				granule: this.samples + BigInt(PRE_SKIP),
				serial: this.serial,
				sequence: this.sequence++,
				packets: this.pending,
			})
		);
		this.pending = [];
		this.pendingSegments = 0;
	}

	close() {
		if (this.closed) return;
		if (this.pending.length === 0) this.writePacket(SILENCE_FRAME);
		this.flush(FLAG_EOS);
		fs.closeSync(this.fd);
		this.closed = true;
	}
}

/**
 * Parse an Ogg file into pages. Test and diagnostic helper; reads the whole file.
 * @param {Buffer} buf
 */
export function parseOggPages(buf) {
	const pages = [];
	let off = 0;
	while (off < buf.length) {
		if (buf.toString('latin1', off, off + 4) !== 'OggS')
			throw new Error(`bad capture at ${off}`);
		const nseg = buf[off + 26];
		const lacing = [...buf.subarray(off + 27, off + 27 + nseg)];
		const bodyLen = lacing.reduce((a, b) => a + b, 0);
		const total = 27 + nseg + bodyLen;
		const page = Buffer.from(buf.subarray(off, off + total));
		const stored = page.readUInt32LE(22);
		page.writeUInt32LE(0, 22);
		pages.push({
			flags: buf[off + 5],
			granule: buf.readBigUInt64LE(off + 6),
			serial: buf.readUInt32LE(off + 14),
			sequence: buf.readUInt32LE(off + 18),
			crcOk: oggCrc(page) === stored,
			segments: nseg,
			packets: lacing.filter((l) => l < 255).length,
			bodyLen,
		});
		off += total;
	}
	return pages;
}
