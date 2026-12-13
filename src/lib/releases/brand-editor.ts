/**
 * The brand editor's logic with no DOM in it, so it can be tested: snapping, drag and resize
 * maths, keyboard nudging, the undo stack, and small helpers for layers and image shrinking.
 * Everything is in percent of the picture (0 to 100), as in the spec.
 */
import {
	BRAND_LIMITS,
	type BrandFont,
	type BoxLayer,
	type ImageLayer,
	type Layer,
	type LayerType,
	type Rect,
	type TextLayer,
} from './brand.js';

export const MIN_SIZE = 2;
/** Where a moving edge or centre snaps: the 4% margins, the thirds and the middle. */
export const SNAP_TARGETS = [4, 100 / 3, 50, 200 / 3, 96];

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round2 = (v: number) => Math.round(v * 100) / 100;

export type Guides = { x: number[]; y: number[] };
export const NO_GUIDES: Guides = { x: [], y: [] };

/** Keep a rectangle on the picture, at least `min` big. */
export function clampRect(r: Rect, min = MIN_SIZE): Rect {
	const w = clamp(r.w, min, 100);
	const h = clamp(r.h, min, 100);
	return {
		x: round2(clamp(r.x, 0, 100 - w)),
		y: round2(clamp(r.y, 0, 100 - h)),
		w: round2(w),
		h: round2(h),
	};
}

/**
 * The smallest shift (within `threshold`) that puts one of the given points on a target.
 * Returns the shift and the target it lands on, or none.
 */
export function snapPoints(
	points: number[],
	threshold: number,
	targets: number[] = SNAP_TARGETS
): { shift: number; guide: number } | null {
	let best: { shift: number; guide: number } | null = null;
	for (const p of points)
		for (const t of targets) {
			const d = t - p;
			if (Math.abs(d) <= threshold && (!best || Math.abs(d) < Math.abs(best.shift)))
				best = { shift: d, guide: t };
		}
	return best;
}

export type MoveOptions = { snap?: boolean; threshold?: number };

/** Drag a rectangle by (dx, dy) percent from where it started. */
export function moveRect(
	start: Rect,
	dx: number,
	dy: number,
	{ snap = true, threshold = 1.2 }: MoveOptions = {}
): { rect: Rect; guides: Guides } {
	let x = clamp(start.x + dx, 0, 100 - start.w);
	let y = clamp(start.y + dy, 0, 100 - start.h);
	const guides: Guides = { x: [], y: [] };
	if (snap) {
		const sx = snapPoints([x, x + start.w / 2, x + start.w], threshold);
		if (sx) {
			x += sx.shift;
			guides.x.push(sx.guide);
		}
		const sy = snapPoints([y, y + start.h / 2, y + start.h], threshold);
		if (sy) {
			y += sy.shift;
			guides.y.push(sy.guide);
		}
		x = clamp(x, 0, 100 - start.w);
		y = clamp(y, 0, 100 - start.h);
	}
	return { rect: { x: round2(x), y: round2(y), w: start.w, h: start.h }, guides };
}

export type Handle = 'nw' | 'ne' | 'sw' | 'se';
export type ResizeOptions = MoveOptions & {
	/** Keep the layer's shape (width over height) while resizing. */
	lockAspect?: boolean;
	min?: number;
};

/** Drag a corner handle by (dx, dy) percent. The opposite corner stays put. */
export function resizeRect(
	start: Rect,
	handle: Handle,
	dx: number,
	dy: number,
	{ snap = true, threshold = 1.2, lockAspect = false, min = MIN_SIZE }: ResizeOptions = {}
): { rect: Rect; guides: Guides } {
	const west = handle === 'nw' || handle === 'sw';
	const north = handle === 'nw' || handle === 'ne';
	// The fixed corner and the moving corner.
	const ax = west ? start.x + start.w : start.x;
	const ay = north ? start.y + start.h : start.y;
	let mx = clamp((west ? start.x : start.x + start.w) + dx, 0, 100);
	let my = clamp((north ? start.y : start.y + start.h) + dy, 0, 100);
	const guides: Guides = { x: [], y: [] };
	if (snap && !lockAspect) {
		const sx = snapPoints([mx], threshold);
		if (sx) {
			mx += sx.shift;
			guides.x.push(sx.guide);
		}
		const sy = snapPoints([my], threshold);
		if (sy) {
			my += sy.shift;
			guides.y.push(sy.guide);
		}
	}
	// Distance from the fixed corner toward the handle's own side: it cannot flip past it.
	let w = Math.max(min, west ? ax - mx : mx - ax);
	let h = Math.max(min, north ? ay - my : my - ay);
	// The moving corner must stay on its own side of the fixed one.
	const roomW = west ? ax : 100 - ax;
	const roomH = north ? ay : 100 - ay;
	if (lockAspect) {
		// One scale for both sides, taken from whichever the pointer changed most.
		const sw = w / start.w;
		const sh = h / start.h;
		let s = Math.abs(sw - 1) >= Math.abs(sh - 1) ? sw : sh;
		// The same scale on both sides keeps the shape: both are percents of the same picture.
		s = Math.min(s, roomW / start.w, roomH / start.h);
		s = Math.max(s, min / start.w, min / start.h);
		w = start.w * s;
		h = start.h * s;
		guides.x = [];
		guides.y = [];
	} else {
		w = Math.min(w, roomW);
		h = Math.min(h, roomH);
	}
	return {
		rect: clampRect({ x: west ? ax - w : ax, y: north ? ay - h : ay, w, h }, min),
		guides,
	};
}

const ARROWS: Record<string, [number, number]> = {
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	ArrowUp: [0, -1],
	ArrowDown: [0, 1],
};
export const isArrow = (key: string) => key in ARROWS;

/** Arrow keys move a layer 1%; with Shift, 10%. It never leaves the picture. */
export function nudgeRect(r: Rect, key: string, shift = false): Rect {
	const d = ARROWS[key];
	if (!d) return r;
	const step = shift ? 10 : 1;
	return {
		...r,
		x: round2(clamp(r.x + d[0] * step, 0, 100 - r.w)),
		y: round2(clamp(r.y + d[1] * step, 0, 100 - r.h)),
	};
}

/**
 * A first 9:16 rectangle for a layer, from its landscape one: same size in pixels and same
 * centre (a 16:9 picture is 1920 by 1080, a 9:16 one 1080 by 1920).
 */
export function portraitFromLandscape(r: Rect): Rect {
	const k = 16 / 9;
	const w = Math.min(92, r.w * k);
	const h = Math.min(92, r.h / k);
	return clampRect({ x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h }, 1);
}

// ---------------------------------------------------------------------------------------------
// Undo and redo
// ---------------------------------------------------------------------------------------------

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A deep copy that also works on a Svelte state proxy (structuredClone does not). */
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/**
 * Undo and redo for JSON-safe states. A push with the same `key` soon after the last one
 * replaces it, so typing a word or holding an arrow key is one step, not forty.
 */
export class History<T> {
	private past: T[] = [];
	private future: T[] = [];
	private lastKey: string | null = null;
	private lastAt = 0;
	present: T;

	constructor(
		initial: T,
		private limit = 100,
		private window = 800
	) {
		this.present = clone(initial);
	}

	get canUndo() {
		return this.past.length > 0;
	}
	get canRedo() {
		return this.future.length > 0;
	}

	/** Record a new state. Returns false when nothing changed. */
	push(state: T, key: string | null = null, now = Date.now()): boolean {
		if (same(state, this.present)) return false;
		const coalesce =
			key !== null && key === this.lastKey && now - this.lastAt < this.window && this.canUndo;
		if (!coalesce) {
			this.past.push(this.present);
			if (this.past.length > this.limit) this.past.shift();
		}
		this.present = clone(state);
		this.future = [];
		this.lastKey = key;
		this.lastAt = now;
		return true;
	}

	undo(): T | null {
		const prev = this.past.pop();
		if (prev === undefined) return null;
		this.future.push(this.present);
		this.present = prev;
		this.lastKey = null;
		return clone(prev);
	}

	redo(): T | null {
		const next = this.future.pop();
		if (next === undefined) return null;
		this.past.push(this.present);
		this.present = next;
		this.lastKey = null;
		return clone(next);
	}

	/** Forget everything and start again from this state. */
	reset(state: T) {
		this.past = [];
		this.future = [];
		this.lastKey = null;
		this.present = clone(state);
	}
}

// ---------------------------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------------------------

export const canAddLayer = (layers: Layer[]) => layers.length < BRAND_LIMITS.layersPerScene;

export function newLayerId(existing: Iterable<string>, rand: () => number = Math.random): string {
	const used = new Set(existing);
	let id: string;
	do
		id =
			'l_' +
			Math.floor(rand() * 36 ** 5)
				.toString(36)
				.padStart(5, '0');
	while (used.has(id));
	return id;
}

export type NewLayerOptions = { asset?: string | null; panel?: string; text?: string };

export function newLayer(
	type: LayerType,
	existing: Iterable<string>,
	{ asset = null, panel = '#161A23', text = 'Your text' }: NewLayerOptions = {}
): Layer {
	const id = newLayerId(existing);
	const base = { id, portrait: null, opacity: 1 };
	if (type === 'text')
		return {
			...base,
			type,
			x: 20,
			y: 42,
			w: 60,
			h: 14,
			text,
			size: 6,
			color: '#F2F4F8',
			weight: 'bold',
			align: 'center',
		} satisfies TextLayer;
	if (type === 'box')
		return {
			...base,
			type,
			x: 30,
			y: 30,
			w: 40,
			h: 25,
			fill: panel,
			radius: 8,
		} satisfies BoxLayer;
	return {
		...base,
		type,
		x: 35,
		y: 25,
		w: 30,
		h: 30,
		asset,
		fit: 'contain',
		radius: 0,
	} satisfies ImageLayer;
}

export function duplicateLayer(layer: Layer, existing: Iterable<string>): Layer {
	const copy: Layer = clone(layer);
	copy.id = newLayerId(existing);
	const shift = (r: Rect): Rect => clampRect({ ...r, x: r.x + 2, y: r.y + 2 }, 1);
	Object.assign(copy, shift(copy));
	if (copy.portrait) copy.portrait = shift(copy.portrait);
	return copy;
}

/** Move a layer one step toward the front ("up", later in the list) or the back. */
export function reorderLayer(layers: Layer[], id: string, dir: 'up' | 'down'): Layer[] {
	const i = layers.findIndex((l) => l.id === id);
	const j = dir === 'up' ? i + 1 : i - 1;
	if (i < 0 || j < 0 || j >= layers.length) return layers;
	const next = layers.slice();
	[next[i], next[j]] = [next[j], next[i]];
	return next;
}

export function setLayerRect(layer: Layer, portrait: boolean, rect: Rect): Layer {
	if (portrait && layer.portrait) return { ...layer, portrait: { ...rect } };
	return { ...layer, x: rect.x, y: rect.y, w: rect.w, h: rect.h };
}

// ---------------------------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------------------------

/** The font stack for each brand font, as the preview draws it. */
export const FONT_STACKS: Record<BrandFont, string> = {
	sans: "system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
	serif: "Georgia, 'Times New Roman', serif",
	mono: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
	rounded:
		"ui-rounded, 'SF Pro Rounded', Nunito, 'Varela Round', 'Hiragino Maru Gothic ProN', system-ui, sans-serif",
	condensed:
		"'Arial Narrow', 'Roboto Condensed', 'Helvetica Neue Condensed', 'Liberation Sans Narrow', 'Oswald', sans-serif",
};
export const fontStack = (font: BrandFont) => FONT_STACKS[font] ?? FONT_STACKS.sans;

/** Three stand-in speaker tiles, so the Main scene shows what the layers will cover. */
export function sampleTiles(portrait: boolean): Rect[] {
	if (portrait) return [0, 1, 2].map((i) => ({ x: 6, y: 8 + i * 30, w: 88, h: 27 }));
	return [0, 1, 2].map((i) => ({ x: 4 + i * 31.33, y: 28, w: 29.33, h: 44 }));
}

/** The sizes to try when shrinking a picture for upload: biggest first, then smaller. */
export function shrinkAttempts(
	width: number,
	height: number,
	maxSide = 1600
): { width: number; height: number; quality: number }[] {
	const scale = Math.min(1, maxSide / Math.max(width, height));
	const out: { width: number; height: number; quality: number }[] = [];
	for (const [step, quality] of [
		[1, 0.92],
		[1, 0.8],
		[1, 0.65],
		[0.75, 0.8],
		[0.75, 0.6],
		[0.5, 0.7],
		[0.35, 0.6],
	] as const)
		out.push({
			width: Math.max(1, Math.round(width * scale * step)),
			height: Math.max(1, Math.round(height * scale * step)),
			quality,
		});
	return out;
}
