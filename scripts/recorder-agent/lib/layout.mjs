// Geometry of the video: a grid of speaker tiles above a caption band. Pure functions so
// the renderer and the tests agree on where everything is.

const even = (/** @type {number} */ n) => Math.round(n / 2) * 2;
const floorEven = (/** @type {number} */ n) => Math.floor(n / 2) * 2;

/** Columns and rows for `n` tiles (1 to 9). Portrait stacks instead of widening. @param {number} n @param {boolean} portrait */
export function gridFor(n, portrait) {
	if (n <= 1) return { cols: 1, rows: 1 };
	if (n === 2) return portrait ? { cols: 1, rows: 2 } : { cols: 2, rows: 1 };
	if (n <= 4) return { cols: 2, rows: 2 };
	if (n <= 6) return portrait ? { cols: 2, rows: 3 } : { cols: 3, rows: 2 };
	return { cols: 3, rows: 3 };
}

/**
 * @typedef {{
 *   x: number, y: number, w: number, h: number,
 *   avatar: { cx: number, cy: number, d: number },
 *   name: { cx: number, cy: number, size: number },
 *   wave: { x: number, y: number, w: number, h: number },
 *   bubble: { x: number, y: number, w: number, h: number, size: number },
 * }} Tile
 */

/**
 * Lay out `n` tiles on a width x height canvas. All numbers are integers, positions in
 * canvas pixels; `avatar`, `name` and `wave` are in canvas pixels too.
 * With `bubbles` (the default) captions sit in a box inside each speaker's own tile, so the
 * tiles use the whole canvas; without it a caption band is kept free along the bottom.
 * @param {number} width @param {number} height @param {number} n
 * @param {{ bubbles?: boolean }} [opts]
 */
export function computeLayout(width, height, n, { bubbles = true } = {}) {
	const portrait = height > width;
	const margin = even(Math.min(width, height) * 0.04);
	const gap = even(margin / 2);
	const captionBand = bubbles ? margin : even(height * 0.2);
	const area = { x: margin, y: margin, w: width - margin * 2, h: height - margin - captionBand };
	const count = Math.max(1, Math.min(9, n));
	const { cols, rows } = gridFor(count, portrait);
	let cw = Math.floor((area.w - gap * (cols - 1)) / cols);
	let ch = Math.floor((area.h - gap * (rows - 1)) / rows);
	if (count === 1) {
		// One large centred tile, not the whole screen.
		cw = floorEven(area.w * (portrait ? 1 : 0.72));
		ch = floorEven(area.h * (portrait ? 0.62 : 0.9));
	}
	/** @type {Tile[]} */
	const tiles = [];
	for (let i = 0; i < count; i++) {
		const row = Math.floor(i / cols);
		const inRow = row === rows - 1 ? count - row * cols : cols;
		const col = i - row * cols;
		// A short last row is centred.
		const rowWidth = inRow * cw + (inRow - 1) * gap;
		const x = floorEven(area.x + (area.w - rowWidth) / 2 + col * (cw + gap));
		const gridH = rows * ch + (rows - 1) * gap;
		const y = floorEven(area.y + (area.h - gridH) / 2 + row * (ch + gap));
		const w = floorEven(cw);
		const h = floorEven(ch);
		const d = bubbles ? even(Math.min(w * 0.34, h * 0.32)) : even(Math.min(w * 0.42, h * 0.46));
		const avatarY = Math.round(h * (bubbles ? 0.27 : 0.38));
		const bubbleSize = Math.max(20, Math.min(44, even(h * 0.07)));
		const pad = even(Math.max(8, w * 0.04));
		tiles.push({
			x,
			y,
			w,
			h,
			avatar: { cx: x + w / 2, cy: y + avatarY, d },
			name: {
				cx: x + w / 2,
				cy: y + avatarY + d / 2 + Math.round(h * (bubbles ? 0.065 : 0.09)),
				size: Math.max(22, Math.min(56, even(h * 0.075))),
			},
			wave: {
				x: x + even(w * 0.1),
				y: y + even(h * (bubbles ? 0.55 : 0.76)),
				w: even(w * 0.8),
				h: even(h * (bubbles ? 0.07 : 0.16)),
			},
			bubble: {
				x: x + pad,
				y: y + even(h * 0.64),
				w: w - pad * 2,
				h: even(h * 0.32),
				size: bubbleSize,
			},
		});
	}
	return { width, height, portrait, margin, captionBand, area, tiles };
}
