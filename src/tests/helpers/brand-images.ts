/** Tiny image headers for tests: enough bytes for the sniffer, not real pictures. */
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const pad = (head: number[], total = 64) =>
	Uint8Array.from([...head, ...new Array(Math.max(0, total - head.length)).fill(0)]);

export const png = (w: number, h: number) =>
	pad([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...be32(13),
		0x49,
		0x48,
		0x44,
		0x52,
		...be32(w),
		...be32(h),
	]);

export const jpeg = (w: number, h: number) =>
	pad([
		0xff,
		0xd8,
		// an APP0 segment first, so the scan has to skip it
		0xff,
		0xe0,
		0x00,
		0x10,
		...new Array(14).fill(0x4a),
		// SOF0: length 17, precision 8, height, width
		0xff,
		0xc0,
		0x00,
		0x11,
		0x08,
		h >> 8,
		h & 255,
		w >> 8,
		w & 255,
	]);

const riff = (kind: string, body: number[]) =>
	pad([
		...'RIFF'.split('').map((c) => c.charCodeAt(0)),
		0,
		0,
		0,
		0,
		...'WEBP'.split('').map((c) => c.charCodeAt(0)),
		...kind.split('').map((c) => c.charCodeAt(0)),
		0,
		0,
		0,
		0,
		...body,
	]);

/** Lossy WebP header. */
export const webp = (w: number, h: number) =>
	riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, w >> 8, h & 255, h >> 8]);
/** Lossless WebP header. */
export const webpLossless = (w: number, h: number) => {
	const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
	return riff('VP8L', [
		0x2f,
		bits & 255,
		(bits >> 8) & 255,
		(bits >> 16) & 255,
		(bits >>> 24) & 255,
	]);
};
/** Extended WebP header (flags byte, 3 reserved, then 24-bit width-1 and height-1). */
export const webpExtended = (w: number, h: number, flags = 0) =>
	riff('VP8X', [
		flags,
		0,
		0,
		0,
		(w - 1) & 255,
		((w - 1) >> 8) & 255,
		((w - 1) >> 16) & 255,
		(h - 1) & 255,
		((h - 1) >> 8) & 255,
		((h - 1) >> 16) & 255,
	]);

export const b64 = (bytes: Uint8Array) => {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
};
