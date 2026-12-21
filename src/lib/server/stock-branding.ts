/**
 * /chart branding: turn what a server looks like into chart colors. Pure: no network, no D1.
 *
 * Sources, strongest first (stock-branding-io.ts gathers them):
 *   1. the owner's accent color            (Stock settings)
 *   2. the owner's style hint, a few words ("ocean", "neon")
 *   3. the dominant color of the server icon
 *   4. a theme word in the server description, only when it is clear. No clear theme, no change.
 *
 * Branding tints the background, panel and grid, and gives the chart an accent. It never touches
 * the up and down colors (green and red mean something) unless the owner sets them.
 */

export type Theme = 'dark' | 'light';
export type Hex = `#${string}`;

export interface Palette {
	bg: Hex;
	panel: Hex;
	grid: Hex;
	text: Hex;
	muted: Hex;
	up: Hex;
	down: Hex;
	accent: Hex | null;
}

export interface Branding {
	accent?: string | null;
	bg?: string | null;
	up?: string | null;
	down?: string | null;
	serverName?: string | null;
	/** The server icon's bytes (PNG, JPEG, GIF or WebP), shown as a small badge. */
	iconBytes?: Uint8Array | null;
}

export const BASE: Record<Theme, Omit<Palette, 'accent'>> = {
	dark: {
		bg: '#0f1419',
		panel: '#161c24',
		grid: '#2a323d',
		text: '#e6edf3',
		muted: '#8b98a5',
		up: '#2ecc71',
		down: '#ff5c5c',
	},
	light: {
		bg: '#ffffff',
		panel: '#f6f8fa',
		grid: '#d8dee4',
		text: '#1f2328',
		muted: '#59636e',
		up: '#1a8f4c',
		down: '#d1242f',
	},
};

type RGB = [number, number, number];

/** `#rgb` or `#rrggbb` to `#rrggbb` lowercase, or null. */
export function normalizeHex(v: unknown): Hex | null {
	if (typeof v !== 'string') return null;
	const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
	if (!m) return null;
	const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
	return `#${h.toLowerCase()}` as Hex;
}

export function hexToRgb(hex: string): RGB {
	const h = normalizeHex(hex) ?? '#000000';
	return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

export function rgbToHex([r, g, b]: RGB): Hex {
	const c = (n: number) =>
		Math.max(0, Math.min(255, Math.round(n)))
			.toString(16)
			.padStart(2, '0');
	return `#${c(r)}${c(g)}${c(b)}` as Hex;
}

/** Blend `b` over `a` by `t` (0 = a, 1 = b). */
export function mix(a: string, b: string, t: number): Hex {
	const x = hexToRgb(a);
	const y = hexToRgb(b);
	return rgbToHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** WCAG relative luminance. */
export function luminance(hex: string): number {
	const [r, g, b] = hexToRgb(hex).map((v) => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
	return (hi + 0.05) / (lo + 0.05);
}

/** Push `color` toward white (on a dark background) or black (on a light one) until it reads. */
export function ensureContrast(color: string, against: string, min = 3): Hex {
	if (contrast(color, against) >= min) return (normalizeHex(color) ?? '#000000') as Hex;
	// Whichever extreme reads better on this background (not simply the lighter or darker side).
	const toward: Hex =
		contrast('#ffffff', against) >= contrast('#000000', against) ? '#ffffff' : '#000000';
	for (let t = 0.1; t <= 1.0001; t += 0.1) {
		const c = mix(color, toward, t);
		if (contrast(c, against) >= min) return c;
	}
	return toward;
}

/**
 * The icon's accent color from RGBA pixels: the average of pixels that are visible and neither
 * near-white nor near-black, weighted by how saturated they are, so a logo's color wins over its
 * background. Returns null when the icon has no color to speak of (a grey or empty image).
 */
export function accentFromPixels(rgba: ArrayLike<number>): Hex | null {
	let r = 0;
	let g = 0;
	let b = 0;
	let w = 0;
	for (let i = 0; i + 3 < rgba.length; i += 4) {
		const a = rgba[i + 3];
		if (a < 128) continue;
		const pr = rgba[i];
		const pg = rgba[i + 1];
		const pb = rgba[i + 2];
		const max = Math.max(pr, pg, pb);
		const min = Math.min(pr, pg, pb);
		const light = (max + min) / 2 / 255;
		if (light < 0.12 || light > 0.9) continue;
		const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
		const weight = sat * sat;
		r += pr * weight;
		g += pg * weight;
		b += pb * weight;
		w += weight;
	}
	// Total weight under 1 pixel-equivalent of full color: a grey icon. Say nothing.
	if (w < 4) return null;
	return rgbToHex([r / w, g / w, b / w]);
}

const THEMES: Array<{ accent: string; words: RegExp }> = [
	{ accent: '#7c5cff', words: /\b(space|galaxy|cosmic|cosmos|stars?|nebula|astronomy|night)\b/g },
	{ accent: '#2f8cff', words: /\b(ocean|sea|marine|water|aqua|sky|blue|ice|arctic)\b/g },
	{ accent: '#2fbf71', words: /\b(forest|nature|garden|plants?|eco|green|jungle|farm)\b/g },
	{ accent: '#ff8a3d', words: /\b(sunset|sunrise|sunny|warm|fire|orange|autumn|desert)\b/g },
	{ accent: '#e0b13a', words: /\b(gold|golden|wealth|luxury|royal)\b/g },
	{ accent: '#ff2bd6', words: /\b(neon|cyber|cyberpunk|synthwave|vaporwave|retro)\b/g },
	{ accent: '#ff7eb6', words: /\b(pink|cute|kawaii|pastel)\b/g },
	{ accent: '#e5484d', words: /\b(red|crimson|blood|ruby)\b/g },
];

/**
 * An accent from free text, only when it points one way. No matching word, or two themes tied for
 * the most matches, gives null: a description that does not suggest a look is left alone.
 */
export function accentFromText(text: unknown): string | null {
	if (typeof text !== 'string' || !text.trim()) return null;
	const t = text.toLowerCase().slice(0, 1000);
	const scored = THEMES.map((th) => ({ accent: th.accent, n: (t.match(th.words) ?? []).length }))
		.filter((s) => s.n > 0)
		.sort((a, b) => b.n - a.n);
	if (!scored.length) return null;
	if (scored.length > 1 && scored[0].n === scored[1].n) return null;
	return scored[0].accent;
}

/** Final colors for a theme: the base palette, tinted by whatever branding is set. */
export function derivePalette(theme: Theme, branding?: Branding | null): Palette {
	const base = BASE[theme];
	const accent = normalizeHex(branding?.accent);
	const own = normalizeHex(branding?.bg);
	let bg: Hex = own ?? base.bg;
	let panel: Hex = base.panel;
	let grid: Hex = base.grid;
	const tint = theme === 'dark' ? 1 : 0.7;
	if (own) {
		panel = mix(own, theme === 'dark' ? '#ffffff' : '#000000', 0.05);
		grid = mix(own, theme === 'dark' ? '#ffffff' : '#000000', 0.16);
	} else if (accent) {
		bg = mix(base.bg, accent, 0.07 * tint);
		panel = mix(base.panel, accent, 0.1 * tint);
		grid = mix(base.grid, accent, 0.18 * tint);
	}
	// Text must stay readable on whatever background came out.
	const text = ensureContrast(base.text, bg, 7);
	const muted = ensureContrast(base.muted, bg, 4.5);
	const up = ensureContrast(normalizeHex(branding?.up) ?? base.up, bg, 3);
	const down = ensureContrast(normalizeHex(branding?.down) ?? base.down, bg, 3);
	return {
		bg,
		panel,
		grid,
		text,
		muted,
		up,
		down,
		accent: accent ? ensureContrast(accent, bg, 3) : null,
	};
}
