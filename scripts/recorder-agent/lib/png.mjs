import zlib from 'node:zlib';

// A tiny RGBA canvas with anti-aliased shapes and a PNG encoder. The renderer draws its
// static layers (tiles, avatars, rings) here, so ffmpeg only has to composite them.

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

/** @param {Uint8Array} buf */
function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** @param {string} hex "#RRGGBB" */
export function parseHex(hex) {
	const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!m) throw new Error(`Not a #RRGGBB colour: ${hex}`);
	return /** @type {[number, number, number]} */ ([
		parseInt(m[1], 16),
		parseInt(m[2], 16),
		parseInt(m[3], 16),
	]);
}

const clamp01 = (/** @type {number} */ v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export class Canvas {
	/** @param {number} width @param {number} height */
	constructor(width, height) {
		this.width = width;
		this.height = height;
		this.data = new Uint8Array(width * height * 4); // transparent black
	}

	/** @param {string} hex */
	fill(hex) {
		const [r, g, b] = parseHex(hex);
		for (let i = 0; i < this.data.length; i += 4) {
			this.data[i] = r;
			this.data[i + 1] = g;
			this.data[i + 2] = b;
			this.data[i + 3] = 255;
		}
	}

	/**
	 * Source-over blend of one colour with coverage `a` (0..1) onto a pixel.
	 * @param {number} x @param {number} y @param {[number, number, number]} rgb @param {number} a
	 */
	blend(x, y, rgb, a) {
		if (a <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
		const i = (y * this.width + x) * 4;
		const d = this.data;
		const da = d[i + 3] / 255;
		const outA = a + da * (1 - a);
		if (outA <= 0) return;
		for (let c = 0; c < 3; c++)
			d[i + c] = Math.round((rgb[c] * a + d[i + c] * da * (1 - a)) / outA);
		d[i + 3] = Math.round(outA * 255);
	}

	/**
	 * Fill and/or stroke a rounded rectangle, anti-aliased.
	 * @param {number} x @param {number} y @param {number} w @param {number} h @param {number} r
	 * @param {{ fill?: string, fillAlpha?: number, stroke?: string, strokeWidth?: number, strokeAlpha?: number }} style
	 */
	roundRect(x, y, w, h, r, { fill, fillAlpha = 1, stroke, strokeWidth = 0, strokeAlpha = 1 }) {
		const f = fill ? parseHex(fill) : null;
		const s = stroke ? parseHex(stroke) : null;
		const cx = x + w / 2;
		const cy = y + h / 2;
		const hx = w / 2 - r;
		const hy = h / 2 - r;
		const pad = 2;
		for (
			let py = Math.max(0, Math.floor(y) - pad);
			py < Math.min(this.height, Math.ceil(y + h) + pad);
			py++
		) {
			for (
				let px = Math.max(0, Math.floor(x) - pad);
				px < Math.min(this.width, Math.ceil(x + w) + pad);
				px++
			) {
				const qx = Math.abs(px + 0.5 - cx) - hx;
				const qy = Math.abs(py + 0.5 - cy) - hy;
				// Signed distance to the rounded rectangle: negative inside.
				const d =
					Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
					Math.min(Math.max(qx, qy), 0) -
					r;
				if (f) this.blend(px, py, f, clamp01(0.5 - d) * fillAlpha);
				if (s && strokeWidth > 0) {
					// A band of width strokeWidth just inside the edge.
					const band = clamp01(0.5 - Math.abs(d + strokeWidth / 2) + strokeWidth / 2);
					this.blend(px, py, s, band * strokeAlpha);
				}
			}
		}
	}

	/**
	 * A filled disc, or a ring when `inner` is set.
	 * @param {number} cx @param {number} cy @param {number} radius
	 * @param {string} hex @param {{ inner?: number, alpha?: number }} [opts]
	 */
	disc(cx, cy, radius, hex, { inner = 0, alpha = 1 } = {}) {
		const rgb = parseHex(hex);
		const pad = 2;
		for (
			let py = Math.max(0, Math.floor(cy - radius) - pad);
			py < Math.min(this.height, Math.ceil(cy + radius) + pad);
			py++
		) {
			for (
				let px = Math.max(0, Math.floor(cx - radius) - pad);
				px < Math.min(this.width, Math.ceil(cx + radius) + pad);
				px++
			) {
				const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
				let cover = clamp01(radius - d + 0.5);
				if (inner > 0) cover *= clamp01(d - inner + 0.5);
				this.blend(px, py, rgb, cover * alpha);
			}
		}
	}

	/**
	 * Draw a square RGBA image (raw bytes) clipped to a circle.
	 * @param {Uint8Array} rgba size*size*4 bytes
	 * @param {number} size
	 * @param {number} cx @param {number} cy
	 */
	circleImage(rgba, size, cx, cy) {
		const r = size / 2;
		const x0 = Math.round(cx - r);
		const y0 = Math.round(cy - r);
		for (let j = 0; j < size; j++) {
			for (let i = 0; i < size; i++) {
				const d = Math.hypot(i + 0.5 - r, j + 0.5 - r);
				const cover = clamp01(r - d + 0.5) * (rgba[(j * size + i) * 4 + 3] / 255);
				if (cover <= 0) continue;
				const o = (j * size + i) * 4;
				this.blend(x0 + i, y0 + j, [rgba[o], rgba[o + 1], rgba[o + 2]], cover);
			}
		}
	}

	/**
	 * Draw a raw RGBA image at (x, y), optionally with rounded corners and an opacity.
	 * @param {Uint8Array} rgba w*h*4 bytes (not premultiplied)
	 * @param {number} w @param {number} h @param {number} x @param {number} y
	 * @param {{ opacity?: number, radius?: number }} [opts] radius in pixels
	 */
	drawImage(rgba, w, h, x, y, { opacity = 1, radius = 0 } = {}) {
		const r = Math.max(0, Math.min(radius, w / 2, h / 2));
		const hx = w / 2 - r;
		const hy = h / 2 - r;
		for (let j = 0; j < h; j++) {
			for (let i = 0; i < w; i++) {
				const o = (j * w + i) * 4;
				let cover = (rgba[o + 3] / 255) * opacity;
				if (cover <= 0) continue;
				if (r > 0) {
					const qx = Math.abs(i + 0.5 - w / 2) - hx;
					const qy = Math.abs(j + 0.5 - h / 2) - hy;
					if (qx > -1 && qy > -1) {
						const d =
							Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
							Math.min(Math.max(qx, qy), 0) -
							r;
						cover *= clamp01(0.5 - d);
					}
				}
				this.blend(x + i, y + j, [rgba[o], rgba[o + 1], rgba[o + 2]], cover);
			}
		}
	}

	/**
	 * Paint one colour through a coverage mask (0..255 per pixel), for text.
	 * @param {Uint8Array} mask w*h bytes
	 * @param {number} w @param {number} h @param {number} x @param {number} y
	 * @param {string} hex @param {number} [opacity]
	 */
	drawMask(mask, w, h, x, y, hex, opacity = 1) {
		const rgb = parseHex(hex);
		for (let j = 0; j < h; j++) {
			for (let i = 0; i < w; i++) {
				const m = mask[j * w + i];
				if (m) this.blend(x + i, y + j, rgb, (m / 255) * opacity);
			}
		}
	}

	/** Encode as a PNG file. */
	toPng() {
		const { width, height, data } = this;
		const stride = width * 4;
		const raw = Buffer.alloc((stride + 1) * height);
		for (let y = 0; y < height; y++) {
			raw[y * (stride + 1)] = 0; // filter: none
			Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(
				raw,
				y * (stride + 1) + 1
			);
		}
		const chunk = (/** @type {string} */ type, /** @type {Buffer} */ body) => {
			const out = Buffer.alloc(12 + body.length);
			out.writeUInt32BE(body.length, 0);
			out.write(type, 4, 'latin1');
			body.copy(out, 8);
			out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
			return out;
		};
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(width, 0);
		ihdr.writeUInt32BE(height, 4);
		ihdr[8] = 8; // bit depth
		ihdr[9] = 6; // RGBA
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk('IHDR', ihdr),
			chunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
			chunk('IEND', Buffer.alloc(0)),
		]);
	}
}
