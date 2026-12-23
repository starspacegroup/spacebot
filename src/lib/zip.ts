/**
 * A minimal ZIP writer: files stored without compression, names UTF-8, one pass, no dependencies.
 * Enough to hand an owner many files at once. Pure, so it runs on Workers.
 */

const TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

/** CRC-32 of the bytes, as ZIP stores it. */
export function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFile {
	name: string;
	data: Uint8Array | string;
	modified?: Date;
}

/** A name safe to put in an archive: no path climbing, no control characters, forward slashes. */
export function zipName(name: string): string {
	const parts = String(name)
		.replace(/\\/g, '/')
		.split('/')
		.map((p) => p.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').trim())
		.filter((p) => p && p !== '.' && p !== '..');
	return parts.join('/').slice(0, 200) || 'file';
}

function dosTime(d: Date) {
	const date = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
	const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
	return { date: Math.max(0, date), time };
}

export function buildZip(files: ZipFile[], now = new Date()): Uint8Array {
	const enc = new TextEncoder();
	const chunks: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	const seen = new Set<string>();

	for (const file of files) {
		let name = zipName(file.name);
		// Two files with one name would hide each other in most tools.
		for (let n = 2; seen.has(name); n++) name = name.replace(/(\.[^./]*)?$/, `-${n}$1`);
		seen.add(name);
		const nameBytes = enc.encode(name);
		const data = typeof file.data === 'string' ? enc.encode(file.data) : file.data;
		const crc = crc32(data);
		const { date, time } = dosTime(file.modified ?? now);

		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(4, 20, true);
		local.setUint16(6, 0x0800, true); // names are UTF-8
		local.setUint16(8, 0, true); // stored
		local.setUint16(10, time, true);
		local.setUint16(12, date, true);
		local.setUint32(14, crc, true);
		local.setUint32(18, data.length, true);
		local.setUint32(22, data.length, true);
		local.setUint16(26, nameBytes.length, true);
		local.setUint16(28, 0, true);
		chunks.push(new Uint8Array(local.buffer), nameBytes, data);

		const entry = new DataView(new ArrayBuffer(46));
		entry.setUint32(0, 0x02014b50, true);
		entry.setUint16(4, 20, true);
		entry.setUint16(6, 20, true);
		entry.setUint16(8, 0x0800, true);
		entry.setUint16(10, 0, true);
		entry.setUint16(12, time, true);
		entry.setUint16(14, date, true);
		entry.setUint32(16, crc, true);
		entry.setUint32(20, data.length, true);
		entry.setUint32(24, data.length, true);
		entry.setUint16(28, nameBytes.length, true);
		entry.setUint32(42, offset, true);
		central.push(new Uint8Array(entry.buffer), nameBytes);

		offset += 30 + nameBytes.length + data.length;
	}

	const centralSize = central.reduce((n, c) => n + c.length, 0);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, seen.size, true);
	end.setUint16(10, seen.size, true);
	end.setUint32(12, centralSize, true);
	end.setUint32(16, offset, true);

	const all = [...chunks, ...central, new Uint8Array(end.buffer)];
	const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
	let at = 0;
	for (const c of all) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}
