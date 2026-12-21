/**
 * Release Rooms branding: the BrandSpec the editor saves and the recorder agent renders.
 * The contract is docs/release-brand-spec.md. This file is pure (no I/O) so the editor, the
 * routes and the tests all use the same rules.
 *
 * `normalizeBrand` is the one door: anything that comes from a form, a database row or an
 * agent goes through it. It never throws, clamps every number, drops unknown keys and fills
 * every gap with the defaults, so what it returns is always safe to store and to draw.
 */

export const BRAND_FONTS = ['sans', 'serif', 'mono', 'rounded', 'condensed'] as const;
export type BrandFont = (typeof BRAND_FONTS)[number];
export const SCENE_NAMES = ['intro', 'main', 'outro'] as const;
export type SceneName = (typeof SCENE_NAMES)[number];
export const LAYER_TYPES = ['image', 'text', 'box'] as const;
export type LayerType = (typeof LAYER_TYPES)[number];

export const BRAND_LIMITS = {
	layersPerScene: 12,
	idLength: 40,
	textLength: 200,
	nameLength: 60,
	paletteSize: 9,
	secondsMin: 1,
	secondsMax: 10,
	sizeMin: 1,
	sizeMax: 30,
	dimMax: 0.9,
	radiusMax: 50,
	/** The smallest a layer may be, in percent of the picture. */
	minLayer: 1,
	/** Largest spec the save action will read (a full one is about 12 KB). */
	specBytes: 200_000,
} as const;

export type Rect = { x: number; y: number; w: number; h: number };

type LayerBase = Rect & {
	id: string;
	portrait: Rect | null;
	opacity: number;
};
export type ImageLayer = LayerBase & {
	type: 'image';
	asset: string | null;
	fit: 'contain' | 'cover';
	radius: number;
};
export type TextLayer = LayerBase & {
	type: 'text';
	text: string;
	size: number;
	color: string;
	weight: 'normal' | 'bold';
	align: 'left' | 'center' | 'right';
};
export type BoxLayer = LayerBase & {
	type: 'box';
	fill: string;
	radius: number;
};
export type Layer = ImageLayer | TextLayer | BoxLayer;

export type Scene = { seconds: number; layers: Layer[] };
export type MainScene = { layers: Layer[] };

export type BrandSpec = {
	version: 1;
	brand: {
		name: string;
		accent: string;
		background: string;
		panel: string;
		text: string;
		font: BrandFont;
		palette: string[];
		logo: string | null;
		background_image: string | null;
		background_dim: number;
	};
	scenes: { intro: Scene; main: MainScene; outro: Scene };
};

const DEFAULT_COLORS = {
	accent: '#4ECDC4',
	background: '#0D0F14',
	panel: '#161A23',
	text: '#F2F4F8',
	muted: '#8A93A6',
} as const;

const defaultIntro = (): Layer[] => [
	{
		id: 'l_title',
		type: 'text',
		x: 10,
		y: 38,
		w: 80,
		h: 14,
		portrait: null,
		opacity: 1,
		text: '{title}',
		size: 8,
		color: DEFAULT_COLORS.text,
		weight: 'bold',
		align: 'center',
	},
	{
		id: 'l_date',
		type: 'text',
		x: 10,
		y: 54,
		w: 80,
		h: 8,
		portrait: null,
		opacity: 1,
		text: '{date}',
		size: 4,
		color: DEFAULT_COLORS.muted,
		weight: 'normal',
		align: 'center',
	},
];
const defaultOutro = (): Layer[] => [
	{
		id: 'l_credit',
		type: 'text',
		x: 10,
		y: 44,
		w: 80,
		h: 12,
		portrait: null,
		opacity: 1,
		text: 'Recorded with SpaceBot',
		size: 6,
		color: DEFAULT_COLORS.text,
		weight: 'normal',
		align: 'center',
	},
];

/** A fresh default brand each call, so callers may change it freely. */
export const defaultBrand = (): BrandSpec => ({
	version: 1,
	brand: {
		name: '',
		accent: DEFAULT_COLORS.accent,
		background: DEFAULT_COLORS.background,
		panel: DEFAULT_COLORS.panel,
		text: DEFAULT_COLORS.text,
		font: 'sans',
		palette: [],
		logo: null,
		background_image: null,
		background_dim: 0.5,
	},
	scenes: {
		intro: { seconds: 3, layers: defaultIntro() },
		main: { layers: [] },
		outro: { seconds: 3, layers: defaultOutro() },
	},
});
const deepFreeze = <T>(o: T): T => {
	if (o && typeof o === 'object') {
		Object.values(o).forEach(deepFreeze);
		Object.freeze(o);
	}
	return o;
};
/** The default brand, frozen. Use defaultBrand() for a copy you may change. */
export const DEFAULT_BRAND: BrandSpec = deepFreeze(defaultBrand());

// ---------------------------------------------------------------------------------------------
// Normalising
// ---------------------------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, any> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** A number clamped to [min, max] and rounded to 2 places (so a second pass changes nothing). */
function num(v: unknown, min: number, max: number, fallback: number): number {
	const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? +v : NaN;
	if (!Number.isFinite(n)) return fallback;
	const c = Math.min(max, Math.max(min, n));
	return Math.round(c * 100) / 100;
}
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
	typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;

export const isColor = (v: unknown): v is string =>
	typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
const color = (v: unknown, fallback: string) => (isColor(v) ? v.toUpperCase() : fallback);

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
const idOrNull = (v: unknown) => (isId(v) ? v : null);

const cleanText = (v: unknown, max: number, fallback: string) =>
	typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : fallback;

function rect(v: unknown, fallback: Rect): Rect {
	const o = isObject(v) ? v : {};
	const { minLayer: min } = BRAND_LIMITS;
	return {
		x: num(o.x, 0, 100, fallback.x),
		y: num(o.y, 0, 100, fallback.y),
		w: num(o.w, min, 100, fallback.w),
		h: num(o.h, min, 100, fallback.h),
	};
}

function layer(raw: unknown, id: string): Layer | null {
	if (!isObject(raw)) return null;
	const type = oneOf(raw.type, LAYER_TYPES, 'box' as LayerType);
	if (raw.type !== type) return null;
	const r = rect(raw, { x: 10, y: 10, w: 20, h: 20 });
	const base = {
		id,
		...r,
		portrait: isObject(raw.portrait) ? rect(raw.portrait, r) : null,
		opacity: num(raw.opacity, 0, 1, 1),
	};
	if (type === 'image')
		return {
			...base,
			type,
			asset: idOrNull(raw.asset),
			fit: oneOf(raw.fit, ['contain', 'cover'] as const, 'contain'),
			radius: num(raw.radius, 0, BRAND_LIMITS.radiusMax, 0),
		};
	if (type === 'text')
		return {
			...base,
			type,
			text: cleanText(raw.text, BRAND_LIMITS.textLength, ''),
			size: num(raw.size, BRAND_LIMITS.sizeMin, BRAND_LIMITS.sizeMax, 6),
			color: color(raw.color, DEFAULT_COLORS.text),
			weight: oneOf(raw.weight, ['normal', 'bold'] as const, 'normal'),
			align: oneOf(raw.align, ['left', 'center', 'right'] as const, 'center'),
		};
	return {
		...base,
		type,
		fill: color(raw.fill, DEFAULT_COLORS.panel),
		radius: num(raw.radius, 0, BRAND_LIMITS.radiusMax, 0),
	};
}

/** Layers in order: unknown ones dropped, at most 12, every id unique and valid. */
function layers(raw: unknown, fallback: () => Layer[]): Layer[] {
	if (!Array.isArray(raw)) return fallback();
	const items = raw
		.filter((l) => isObject(l) && (LAYER_TYPES as readonly string[]).includes(l.type))
		.slice(0, BRAND_LIMITS.layersPerScene);
	// Keep the first holder of each valid id; the rest get a fresh one that nobody holds.
	const used = new Set<string>();
	const keeps = items.map((l) => {
		if (isId(l.id) && !used.has(l.id)) {
			used.add(l.id);
			return true;
		}
		return false;
	});
	let n = 0;
	const fresh = () => {
		let id: string;
		do id = `l_${++n}`;
		while (used.has(id));
		used.add(id);
		return id;
	};
	const out: Layer[] = [];
	items.forEach((l, i) => {
		const made = layer(l, keeps[i] ? (l.id as string) : fresh());
		if (made) out.push(made);
	});
	return out;
}

/**
 * Anything in, a valid BrandSpec out. Never throws. A second pass returns the same thing.
 */
export function normalizeBrand(input: unknown): BrandSpec {
	try {
		const d = defaultBrand();
		const root = isObject(input) ? input : {};
		const b = isObject(root.brand) ? root.brand : {};
		const scenes = isObject(root.scenes) ? root.scenes : {};
		const scene = (name: SceneName) => (isObject(scenes[name]) ? scenes[name] : {});
		const seconds = (v: unknown, fallback: number) =>
			num(v, BRAND_LIMITS.secondsMin, BRAND_LIMITS.secondsMax, fallback);
		const palette = Array.isArray(b.palette)
			? b.palette
					.filter(isColor)
					.slice(0, BRAND_LIMITS.paletteSize)
					.map((c: string) => c.toUpperCase())
			: [];
		return {
			version: 1,
			brand: {
				name:
					typeof b.name === 'string'
						? cleanText(b.name, BRAND_LIMITS.nameLength, '').trim()
						: d.brand.name,
				accent: color(b.accent, d.brand.accent),
				background: color(b.background, d.brand.background),
				panel: color(b.panel, d.brand.panel),
				text: color(b.text, d.brand.text),
				font: oneOf(b.font, BRAND_FONTS, 'sans'),
				palette,
				logo: idOrNull(b.logo),
				background_image: idOrNull(b.background_image),
				background_dim: num(
					b.background_dim,
					0,
					BRAND_LIMITS.dimMax,
					d.brand.background_dim
				),
			},
			scenes: {
				intro: {
					seconds: seconds(scene('intro').seconds, 3),
					layers: layers(scene('intro').layers, defaultIntro),
				},
				main: { layers: layers(scene('main').layers, () => []) },
				outro: {
					seconds: seconds(scene('outro').seconds, 3),
					layers: layers(scene('outro').layers, defaultOutro),
				},
			},
		};
	} catch {
		return defaultBrand();
	}
}

// ---------------------------------------------------------------------------------------------
// Using a spec
// ---------------------------------------------------------------------------------------------

/** Where a layer is drawn: its 9:16 rectangle when the video is portrait and it has one. */
export function layerRect(layer: Layer, portrait: boolean): Rect {
	const r = portrait && layer.portrait ? layer.portrait : layer;
	return { x: r.x, y: r.y, w: r.w, h: r.h };
}

export type TokenValues = { title?: string; date?: string; brand?: string };

/** Fill {title}, {date} and {brand}. One pass: a value that contains a token is not expanded. */
export function expandTokens(text: string, values: TokenValues): string {
	return String(text ?? '').replace(/\{(title|date|brand)\}/g, (_m, k: keyof TokenValues) =>
		String(values[k] ?? '')
	);
}

/** Every asset id the spec points at. */
export function assetRefs(spec: BrandSpec): string[] {
	const ids = new Set<string>();
	if (spec.brand.logo) ids.add(spec.brand.logo);
	if (spec.brand.background_image) ids.add(spec.brand.background_image);
	for (const s of SCENE_NAMES)
		for (const l of spec.scenes[s].layers) if (l.type === 'image' && l.asset) ids.add(l.asset);
	return [...ids];
}

/** A copy of the spec with every reference to an asset that `gone` accepts set to null. */
export function clearAssetRefs(spec: BrandSpec, gone: (id: string) => boolean): BrandSpec {
	const next: BrandSpec = JSON.parse(JSON.stringify(spec));
	if (next.brand.logo && gone(next.brand.logo)) next.brand.logo = null;
	if (next.brand.background_image && gone(next.brand.background_image))
		next.brand.background_image = null;
	for (const s of SCENE_NAMES)
		for (const l of next.scenes[s].layers)
			if (l.type === 'image' && l.asset && gone(l.asset)) l.asset = null;
	return next;
}

// ---------------------------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------------------------

export const ASSET_LIMITS = {
	bytes: 1024 * 1024,
	side: 4096,
	perServer: 20,
	nameLength: 80,
} as const;
export const ASSET_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AssetMime = (typeof ASSET_MIMES)[number];
export const ASSET_EXT: Record<AssetMime, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
};

export type AssetError = 'empty' | 'tooBig' | 'unsupported' | 'badImage' | 'dimensions' | 'limit';
export type Sniffed = { mime: AssetMime; width: number; height: number };

const u32be = (b: Uint8Array, i: number) =>
	((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const ascii = (b: Uint8Array, i: number, s: string) =>
	[...s].every((c, k) => b[i + k] === c.charCodeAt(0));

function pngSize(b: Uint8Array): Sniffed | null {
	// 8 byte signature, then the IHDR chunk: length, "IHDR", width, height.
	if (b.length < 24 || !ascii(b, 12, 'IHDR')) return null;
	return { mime: 'image/png', width: u32be(b, 16), height: u32be(b, 20) };
}

function jpegSize(b: Uint8Array): Sniffed | null {
	let i = 2;
	while (i + 9 < b.length) {
		if (b[i] !== 0xff) return null;
		const marker = b[i + 1];
		if (marker === 0xff) {
			i++;
			continue;
		}
		// Markers with no length: standalone ones.
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			i += 2;
			continue;
		}
		const len = (b[i + 2] << 8) | b[i + 3];
		// SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC): the frame header holds the size.
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
			return {
				mime: 'image/jpeg',
				height: (b[i + 5] << 8) | b[i + 6],
				width: (b[i + 7] << 8) | b[i + 8],
			};
		if (len < 2) return null;
		i += 2 + len;
	}
	return null;
}

function webpSize(b: Uint8Array): Sniffed | null {
	if (b.length < 30 || !ascii(b, 8, 'WEBP')) return null;
	const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
	if (kind === 'VP8 ') {
		if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
		return {
			mime: 'image/webp',
			width: (b[26] | (b[27] << 8)) & 0x3fff,
			height: (b[28] | (b[29] << 8)) & 0x3fff,
		};
	}
	if (kind === 'VP8L') {
		if (b[20] !== 0x2f) return null;
		const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
		return {
			mime: 'image/webp',
			width: (bits & 0x3fff) + 1,
			height: ((bits >>> 14) & 0x3fff) + 1,
		};
	}
	if (kind === 'VP8X') {
		if (b[20] & 0x02) return null; // animated
		return {
			mime: 'image/webp',
			width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
			height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
		};
	}
	return null;
}

/**
 * What the bytes really are, from their first bytes: PNG, JPEG or WebP, with the size read from
 * the header. Whatever the upload claimed is never consulted. Null when it is anything else
 * (an SVG, a GIF, a renamed script) or the header is cut short.
 */
export function sniffImage(bytes: Uint8Array): Sniffed | null {
	if (
		bytes.length >= 8 &&
		[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => bytes[i] === v)
	)
		return pngSize(bytes);
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return jpegSize(bytes);
	if (bytes.length >= 12 && ascii(bytes, 0, 'RIFF')) return webpSize(bytes);
	return null;
}

export type AssetCheck =
	({ ok: true } & Sniffed & { bytes: number }) | { ok: false; error: AssetError };

/** The upload rules: allowed type (by magic bytes), at most 1 MB and 4096 px a side. */
export function checkAssetBytes(bytes: Uint8Array): AssetCheck {
	if (!bytes.length) return { ok: false, error: 'empty' };
	if (bytes.length > ASSET_LIMITS.bytes) return { ok: false, error: 'tooBig' };
	const s = sniffImage(bytes);
	if (!s) return { ok: false, error: 'unsupported' };
	if (!s.width || !s.height) return { ok: false, error: 'badImage' };
	if (s.width > ASSET_LIMITS.side || s.height > ASSET_LIMITS.side)
		return { ok: false, error: 'dimensions' };
	return { ok: true, ...s, bytes: bytes.length };
}

/** The most base64 text a 1 MB file can make. Longer text is refused before it is decoded. */
export const MAX_BASE64_LENGTH = Math.ceil(ASSET_LIMITS.bytes / 3) * 4 + 4;

/** Decode base64, but only if it is short enough to be a 1 MB file. Null when not valid. */
export function decodeBase64Capped(text: string): Uint8Array | 'tooBig' | null {
	const clean = text.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
	if (clean.length > MAX_BASE64_LENGTH) return 'tooBig';
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return null;
	try {
		const bin = atob(clean);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

export function toBase64(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

/** A name safe to show: no path, no control characters, at most 80 characters. */
export function cleanAssetName(name: unknown): string {
	const base = String(name ?? '')
		.split(/[\\/]/)
		.pop()!
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.trim()
		.slice(0, ASSET_LIMITS.nameLength);
	return base || 'image';
}

export type AssetUpload = { name: string; data: string; claimedMime?: string | null };
export type ValidAsset = {
	ok: true;
	name: string;
	mime: AssetMime;
	bytes: number;
	width: number;
	height: number;
	/** The bytes, base64 without a data URL prefix. */
	data: string;
};

/**
 * The whole upload check: base64 length first (so a huge body is never decoded), then the
 * claimed type if one was sent (SVG and the like are refused), then the bytes themselves.
 * The stored mime is the sniffed one, never the claimed one.
 */
export function validateAssetUpload(
	up: AssetUpload
): ValidAsset | { ok: false; error: AssetError } {
	if (
		up.claimedMime &&
		!(ASSET_MIMES as readonly string[]).includes(up.claimedMime.toLowerCase())
	)
		return { ok: false, error: 'unsupported' };
	const bytes = decodeBase64Capped(String(up.data ?? ''));
	if (bytes === 'tooBig') return { ok: false, error: 'tooBig' };
	if (!bytes) return { ok: false, error: 'badImage' };
	const checked = checkAssetBytes(bytes);
	if (checked.ok === false) return checked;
	return {
		ok: true,
		name: cleanAssetName(up.name),
		mime: checked.mime,
		bytes: checked.bytes,
		width: checked.width,
		height: checked.height,
		data: toBase64(bytes),
	};
}

/** A new asset id: a_ plus 10 hex characters. */
export function newAssetId(): string {
	const b = crypto.getRandomValues(new Uint8Array(5));
	return 'a_' + [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
}
