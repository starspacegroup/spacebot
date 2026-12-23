import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { AgentError, EXIT } from './errors.mjs';
import { resolveBrandFont } from './fonts.mjs';

// Server branding on the agent side. The contract is docs/release-brand-spec.md; this file is
// the agent's twin of the server's normaliser (same rules and limits), plus the code that
// downloads a brand into the session folder and loads it back from files.

export const BRAND_LIMITS = Object.freeze({
	maxLayers: 12,
	maxId: 40,
	maxText: 200,
	maxName: 60,
	maxPalette: 9,
	maxAssetBytes: 1024 * 1024,
	minSeconds: 1,
	maxSeconds: 10,
	maxDim: 0.9,
	maxSize: 30,
	maxRadius: 50,
	minLayer: 1,
});

export const BRAND_FONTS = ['sans', 'serif', 'mono', 'rounded', 'condensed'];
export const ASSET_TYPES = Object.freeze({
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
});
const EXT_TO_MIME = Object.freeze({
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
});

const HEX = /^#[0-9a-f]{6}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect
 * @typedef {{
 *   id: string, type: 'image' | 'text' | 'box', x: number, y: number, w: number, h: number,
 *   portrait: Rect | null, opacity: number,
 *   asset?: string | null, fit?: 'contain' | 'cover', radius?: number,
 *   text?: string, size?: number, color?: string, weight?: 'normal' | 'bold', align?: 'left' | 'center' | 'right',
 *   fill?: string,
 * }} Layer
 * @typedef {{
 *   version: 1,
 *   brand: {
 *     name: string, accent: string, background: string, panel: string, text: string,
 *     font: string, palette: string[], logo: string | null, background_image: string | null,
 *     background_dim: number,
 *   },
 *   scenes: {
 *     intro: { seconds: number, layers: Layer[] },
 *     main: { layers: Layer[] },
 *     outro: { seconds: number, layers: Layer[] },
 *   },
 * }} BrandSpec
 */

/** @returns {Layer[]} */
function defaultIntroLayers() {
	return [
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
			color: '#F2F4F8',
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
			color: '#8A93A6',
			weight: 'normal',
			align: 'center',
		},
	];
}

/** @returns {Layer[]} */
function defaultOutroLayers() {
	return [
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
			color: '#F2F4F8',
			weight: 'normal',
			align: 'center',
		},
	];
}

/** @returns {BrandSpec} */
function buildDefaults() {
	return {
		version: 1,
		brand: {
			name: '',
			accent: '#4ECDC4',
			background: '#0D0F14',
			panel: '#161A23',
			text: '#F2F4F8',
			font: 'sans',
			palette: [],
			logo: null,
			background_image: null,
			background_dim: 0.5,
		},
		scenes: {
			intro: { seconds: 3, layers: defaultIntroLayers() },
			main: { layers: [] },
			outro: { seconds: 3, layers: defaultOutroLayers() },
		},
	};
}

/** @template T @param {T} o @returns {T} */
function deepFreeze(o) {
	if (o && typeof o === 'object') {
		for (const v of Object.values(o)) deepFreeze(v);
		Object.freeze(o);
	}
	return o;
}

/** What an empty brand looks like (today's look). A fresh copy each time. */
export const DEFAULT_BRAND = deepFreeze(buildDefaults());
export const defaultBrand = buildDefaults;

// Normalising -------------------------------------------------------------------------
// These rules are the same as the server's `normalizeBrand` (src/lib/releases/brand.ts): the
// same clamps, defaults, rounding to 2 places, id rules and limits, so a spec that has been
// through either one comes out of the other unchanged.

/** @param {unknown} v */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A number clamped to [min, max] and rounded to 2 places. @param {unknown} v @param {number} min @param {number} max @param {number} dflt */
function num(v, min, max, dflt) {
	const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? +v : NaN;
	if (!Number.isFinite(n)) return dflt;
	return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

/** @param {unknown} v @param {readonly string[]} allowed @param {string} dflt */
const oneOf = (v, allowed, dflt) => (typeof v === 'string' && allowed.includes(v) ? v : dflt);

/** @param {unknown} v @param {string} dflt */
function hex(v, dflt) {
	return typeof v === 'string' && HEX.test(v) ? v.toUpperCase() : dflt;
}

/** @param {unknown} v */
function assetId(v) {
	return typeof v === 'string' && SAFE_ID.test(v) ? v : null;
}

/** Control characters become spaces; cut to `max` UTF-16 units. @param {unknown} v @param {number} max @param {string} dflt */
const cleanText = (v, max, dflt) =>
	typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : dflt;

/** @param {unknown} v @param {Rect} dflt @returns {Rect} */
function rect(v, dflt) {
	const o = isObj(v) ? /** @type {Record<string, unknown>} */ (v) : {};
	return {
		x: num(o.x, 0, 100, dflt.x),
		y: num(o.y, 0, 100, dflt.y),
		w: num(o.w, BRAND_LIMITS.minLayer, 100, dflt.w),
		h: num(o.h, BRAND_LIMITS.minLayer, 100, dflt.h),
	};
}

/** @param {Record<string, any>} raw @param {string} id @returns {Layer} */
function normalizeLayer(raw, id) {
	const r = rect(raw, { x: 10, y: 10, w: 20, h: 20 });
	const base = {
		id,
		...r,
		portrait: isObj(raw.portrait) ? rect(raw.portrait, r) : null,
		opacity: num(raw.opacity, 0, 1, 1),
	};
	if (raw.type === 'image') {
		return {
			...base,
			type: 'image',
			asset: assetId(raw.asset),
			fit: raw.fit === 'cover' ? 'cover' : 'contain',
			radius: num(raw.radius, 0, BRAND_LIMITS.maxRadius, 0),
		};
	}
	if (raw.type === 'text') {
		return {
			...base,
			type: 'text',
			text: cleanText(raw.text, BRAND_LIMITS.maxText, ''),
			size: num(raw.size, 1, BRAND_LIMITS.maxSize, 6),
			color: hex(raw.color, '#F2F4F8'),
			weight: raw.weight === 'bold' ? 'bold' : 'normal',
			align: oneOf(raw.align, ['left', 'center', 'right'], 'center'),
		};
	}
	return {
		...base,
		type: 'box',
		fill: hex(raw.fill, '#161A23'),
		radius: num(raw.radius, 0, BRAND_LIMITS.maxRadius, 0),
	};
}

/**
 * Layers in order: unknown ones dropped, at most 12, every id valid and unique (the first
 * holder of an id keeps it; the rest get l_1, l_2 ...).
 * @param {unknown} raw @param {() => Layer[]} dflt @returns {Layer[]}
 */
function normalizeLayers(raw, dflt) {
	if (!Array.isArray(raw)) return dflt();
	const items = raw
		.filter((l) => isObj(l) && (l.type === 'image' || l.type === 'text' || l.type === 'box'))
		.slice(0, BRAND_LIMITS.maxLayers);
	const used = new Set();
	const keeps = items.map((l) => {
		if (typeof l.id === 'string' && SAFE_ID.test(l.id) && !used.has(l.id)) {
			used.add(l.id);
			return true;
		}
		return false;
	});
	let n = 0;
	const fresh = () => {
		let id;
		do id = `l_${++n}`;
		while (used.has(id));
		used.add(id);
		return id;
	};
	return items.map((l, i) => normalizeLayer(l, keeps[i] ? l.id : fresh()));
}

/**
 * Normalise a brand: fill defaults, clamp numbers into their ranges, drop unknown keys and
 * bad layers. Never throws, whatever it is given. Applying it twice gives the same result.
 * @param {unknown} input
 * @returns {BrandSpec}
 */
export function normalizeBrand(input) {
	try {
		const d = buildDefaults();
		const root = isObj(input) ? /** @type {Record<string, any>} */ (input) : {};
		const b = isObj(root.brand) ? /** @type {Record<string, any>} */ (root.brand) : {};
		const s = isObj(root.scenes) ? /** @type {Record<string, any>} */ (root.scenes) : {};
		const scene = (/** @type {string} */ name) => (isObj(s[name]) ? s[name] : {});
		const seconds = (/** @type {unknown} */ v) =>
			num(v, BRAND_LIMITS.minSeconds, BRAND_LIMITS.maxSeconds, 3);
		return {
			version: 1,
			brand: {
				name:
					typeof b.name === 'string'
						? cleanText(b.name, BRAND_LIMITS.maxName, '').trim()
						: d.brand.name,
				accent: hex(b.accent, d.brand.accent),
				background: hex(b.background, d.brand.background),
				panel: hex(b.panel, d.brand.panel),
				text: hex(b.text, d.brand.text),
				font: oneOf(b.font, BRAND_FONTS, 'sans'),
				palette: Array.isArray(b.palette)
					? b.palette
							.filter(
								(/** @type {unknown} */ c) => typeof c === 'string' && HEX.test(c)
							)
							.slice(0, BRAND_LIMITS.maxPalette)
							.map((/** @type {string} */ c) => c.toUpperCase())
					: [],
				logo: assetId(b.logo),
				background_image: assetId(b.background_image),
				background_dim: num(
					b.background_dim,
					0,
					BRAND_LIMITS.maxDim,
					d.brand.background_dim
				),
			},
			scenes: {
				intro: {
					seconds: seconds(scene('intro').seconds),
					layers: normalizeLayers(scene('intro').layers, defaultIntroLayers),
				},
				main: { layers: normalizeLayers(scene('main').layers, () => []) },
				outro: {
					seconds: seconds(scene('outro').seconds),
					layers: normalizeLayers(scene('outro').layers, defaultOutroLayers),
				},
			},
		};
	} catch {
		return buildDefaults();
	}
}

/** Every asset id a brand uses. @param {BrandSpec} spec */
export function referencedAssets(spec) {
	/** @type {Set<string>} */
	const ids = new Set();
	if (spec.brand.logo) ids.add(spec.brand.logo);
	if (spec.brand.background_image) ids.add(spec.brand.background_image);
	for (const scene of [spec.scenes.intro, spec.scenes.main, spec.scenes.outro])
		for (const l of scene.layers) if (l.type === 'image' && l.asset) ids.add(l.asset);
	return ids;
}

// Geometry and text ---------------------------------------------------------------------

/**
 * A layer's rectangle in pixels on a canvas: the portrait rectangle when the video is 9:16
 * and the layer has one, else the landscape one. Edges are rounded, not the size, so layers
 * that touch stay touching. The result is clipped to the canvas; null when nothing is left.
 * @param {Pick<Layer, 'x' | 'y' | 'w' | 'h' | 'portrait'>} layer
 * @param {boolean} portrait
 * @param {{ width?: number, height?: number }} [canvas] defaults to 1080x1920 or 1920x1080
 * @returns {Rect | null}
 */
export function layerRect(layer, portrait, canvas = {}) {
	const W = canvas.width ?? (portrait ? 1080 : 1920);
	const H = canvas.height ?? (portrait ? 1920 : 1080);
	const r = portrait && layer.portrait ? layer.portrait : layer;
	const x0 = Math.max(0, Math.round((r.x / 100) * W));
	const y0 = Math.max(0, Math.round((r.y / 100) * H));
	const x1 = Math.min(W, Math.round(((r.x + r.w) / 100) * W));
	const y1 = Math.min(H, Math.round(((r.y + r.h) / 100) * H));
	if (x1 <= x0 || y1 <= y0) return null;
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Fill {title}, {date} and {brand}. Values are inserted as they are, never expanded again;
 * other braces are left alone.
 * @param {string} text @param {{ title?: string, date?: string, brand?: string }} values
 */
export function expandTokens(text, values) {
	return String(text).replace(/\{(title|date|brand)\}/g, (_, key) => values[key] ?? '');
}

/**
 * True when an intro or outro still has exactly the default layers (ids do not count, and
 * the default text colour may be the brand's text colour or the built-in one). Such a scene
 * is drawn the way the template always drew it, so default looks stay unchanged.
 * @param {Layer[]} layers @param {'intro' | 'outro'} scene @param {BrandSpec['brand']} brand
 */
export function isDefaultScene(layers, scene, brand) {
	const dflt = scene === 'intro' ? defaultIntroLayers() : defaultOutroLayers();
	const strip = (/** @type {Layer[]} */ ls) =>
		JSON.stringify(
			ls.map(({ id: _id, ...rest }) => ({
				...rest,
				color: rest.color === brand.text || rest.color === '#F2F4F8' ? 'TEXT' : rest.color,
			}))
		);
	return strip(layers) === strip(dflt);
}

// Files -----------------------------------------------------------------------------------

/**
 * The picture type a file's first bytes say it is, or null.
 * @param {Uint8Array} buf @returns {'image/png' | 'image/jpeg' | 'image/webp' | null}
 */
export function sniffImage(buf) {
	if (
		buf.length > 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	)
		return 'image/png';
	if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
		return 'image/jpeg';
	if (
		buf.length > 12 &&
		Buffer.from(buf.subarray(0, 4)).toString('latin1') === 'RIFF' &&
		Buffer.from(buf.subarray(8, 12)).toString('latin1') === 'WEBP'
	)
		return 'image/webp';
	return null;
}

/** @param {string | Buffer} data */
const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');

/** @param {string} file @param {string | Buffer} data */
function writeAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, data);
	fs.renameSync(tmp, file);
}

/**
 * @typedef {{
 *   spec: BrandSpec,
 *   assetFiles: Map<string, string>,
 *   source: 'server' | 'session' | 'override' | 'default' | 'disabled',
 *   description: string,
 *   hash: string,
 *   dir: string | null,
 * }} ResolvedBrand
 */

/** A fingerprint of the spec and of the bytes of every picture it uses. @param {BrandSpec} spec @param {Map<string, string>} assetFiles */
export function brandHash(spec, assetFiles) {
	const parts = [JSON.stringify(spec)];
	for (const id of [...referencedAssets(spec)].sort()) {
		const file = assetFiles.get(id);
		let h = 'missing';
		try {
			if (file) h = sha1(fs.readFileSync(file));
		} catch {
			h = 'unreadable';
		}
		parts.push(`${id}:${h}`);
	}
	return sha1(parts.join('\n'));
}

/**
 * Read a brand from files: a `brand.json` (or .yaml) and the pictures next to it in `assets/`.
 * `where` is the file, or the folder that holds it (or a folder with a `brand/` folder in it).
 * @param {string} where
 * @param {{ log?: import('./log.mjs').Logger, source?: ResolvedBrand['source'] }} [opts]
 * @returns {ResolvedBrand}
 */
export function loadBrandAt(where, { log, source = 'override' } = {}) {
	let file = where;
	if (fs.existsSync(where) && fs.statSync(where).isDirectory()) {
		const candidates = ['brand.json', 'brand.yaml', 'brand.yml'].flatMap((n) => [
			path.join(where, n),
			path.join(where, 'brand', n),
		]);
		file = candidates.find((c) => fs.existsSync(c)) ?? path.join(where, 'brand.json');
	}
	if (!fs.existsSync(file)) {
		throw new AgentError(`No brand file at ${file}.`, {
			code: EXIT.USAGE,
			hint: 'Pass a brand.json, or a folder that holds brand.json and an assets/ folder.',
		});
	}
	/** @type {unknown} */
	let raw;
	try {
		raw = YAML.parse(fs.readFileSync(file, 'utf8'));
	} catch (err) {
		throw new AgentError(
			`${file} is not valid JSON or YAML (${err instanceof Error ? err.message.split('\n')[0] : err}).`,
			{ code: EXIT.USAGE }
		);
	}
	// The raw API answer ({ spec, assets }) is accepted as well as a bare spec.
	const spec = normalizeBrand(
		isObj(raw) && isObj(/** @type {any} */ (raw).spec) ? /** @type {any} */ (raw).spec : raw
	);
	const brandDir = path.dirname(file);
	const assetsDir = path.join(brandDir, 'assets');
	/** @type {Map<string, string>} */
	const assetFiles = new Map();
	if (fs.existsSync(assetsDir)) {
		for (const name of fs.readdirSync(assetsDir).sort()) {
			const m = /^(.+)\.(png|jpe?g|webp)$/i.exec(name);
			if (!m || !SAFE_ID.test(m[1])) continue;
			const full = path.join(assetsDir, name);
			try {
				const stat = fs.statSync(full);
				if (!stat.isFile()) continue;
				if (stat.size === 0 || stat.size > BRAND_LIMITS.maxAssetBytes) {
					log?.warn(`Brand picture ${name} skipped: it must be 1 byte to 1 MB.`);
					continue;
				}
				const fd = fs.openSync(full, 'r');
				const head = Buffer.alloc(16);
				fs.readSync(fd, head, 0, 16, 0);
				fs.closeSync(fd);
				const sniffed = sniffImage(head);
				const claimed = /** @type {Record<string, string>} */ (EXT_TO_MIME)[
					m[2].toLowerCase()
				];
				if (!sniffed || sniffed !== claimed) {
					log?.warn(
						`Brand picture ${name} skipped: its contents are not a ${m[2].toUpperCase()} picture.`
					);
					continue;
				}
				assetFiles.set(m[1], full);
			} catch {
				// unreadable: the layer that uses it draws nothing
			}
		}
	}
	return {
		spec,
		assetFiles,
		source,
		description: '',
		hash: brandHash(spec, assetFiles),
		dir: brandDir,
	};
}

/** Where a session keeps its copy of the brand. @param {string} dir session directory */
export const sessionBrandDir = (dir) => path.join(dir, 'brand');

/**
 * The brand saved in a session folder (`<dir>/brand/brand.json`), or null when there is none.
 * @param {string} dir session directory
 * @param {{ log?: import('./log.mjs').Logger }} [opts]
 */
export function loadBrand(dir, { log } = {}) {
	const file = path.join(sessionBrandDir(dir), 'brand.json');
	if (!fs.existsSync(file)) return null;
	return loadBrandAt(file, { log, source: 'session' });
}

/**
 * Download the brand for a session into `<dir>/brand/` and return it as loaded from there.
 * A picture that fails to download is skipped (or, when an earlier copy exists, kept); the
 * rest of the brand is still used. Null when the client has no server connection.
 * @param {{ brand?: Function, asset?: Function } | null | undefined} client
 * @param {string} sessionId
 * @param {string} dir session directory
 * @param {{ log?: import('./log.mjs').Logger }} [opts]
 * @returns {Promise<ResolvedBrand | null>}
 */
export async function fetchBrand(client, sessionId, dir, { log } = {}) {
	if (!client || typeof client.brand !== 'function') return null;
	const res = await client.brand(sessionId);
	if (res === null || res === undefined) return null;
	const spec = normalizeBrand(isObj(res) && 'spec' in res ? res.spec : res);
	const listed = new Map(
		(isObj(res) && Array.isArray(/** @type {any} */ (res).assets)
			? /** @type {any} */ (res).assets
			: []
		)
			.filter(
				(a /** @type {any} */) => isObj(a) && typeof a.id === 'string' && SAFE_ID.test(a.id)
			)
			.map((a /** @type {any} */) => [a.id, a])
	);
	const brandDir = sessionBrandDir(dir);
	const assetsDir = path.join(brandDir, 'assets');
	fs.mkdirSync(assetsDir, { recursive: true });
	const wanted = referencedAssets(spec);
	/** @type {Set<string>} */
	const keep = new Set();
	for (const id of wanted) {
		const meta = listed.get(id);
		const existing = fs.readdirSync(assetsDir).find((n) => n.replace(/\.[^.]+$/, '') === id);
		try {
			if (!meta) throw new Error('the server did not list it');
			const mime = String(meta.mime ?? '');
			const ext = /** @type {Record<string, string>} */ (ASSET_TYPES)[mime];
			if (!ext) throw new Error(`type ${mime || 'unknown'} is not PNG, JPEG or WebP`);
			if (typeof client.asset !== 'function') throw new Error('no asset download');
			const buf = Buffer.from(await client.asset(id));
			if (buf.length === 0 || buf.length > BRAND_LIMITS.maxAssetBytes)
				throw new Error('empty or over 1 MB');
			if (sniffImage(buf) !== mime) throw new Error(`the bytes are not a ${mime} picture`);
			// Replace any earlier copy of this id (it may have another extension).
			for (const n of fs.readdirSync(assetsDir))
				if (n.replace(/\.[^.]+$/, '') === id)
					fs.rmSync(path.join(assetsDir, n), { force: true });
			writeAtomic(path.join(assetsDir, `${id}.${ext}`), buf);
			keep.add(`${id}.${ext}`);
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			if (existing) {
				keep.add(existing);
				log?.warn(
					`Brand picture ${id} not downloaded (${why}); using the copy saved earlier.`
				);
			} else {
				log?.warn(
					`Brand picture ${id} not downloaded (${why}); layers that use it draw nothing.`
				);
			}
		}
	}
	// Pictures the brand no longer uses go away, so the folder matches the brand.
	for (const n of fs.readdirSync(assetsDir))
		if (!keep.has(n)) fs.rmSync(path.join(assetsDir, n), { force: true });
	writeAtomic(path.join(brandDir, 'brand.json'), `${JSON.stringify(spec, null, 2)}\n`);
	return loadBrandAt(path.join(brandDir, 'brand.json'), { log, source: 'server' });
}

/**
 * Decide which brand a render uses, and say where it came from.
 *
 *  1. `brandPath` (render --brand): that file or folder; the server is not asked.
 *  2. `fetchEnabled: false` (render --no-brand): the defaults; the server and the saved copy are ignored.
 *  3. A server connection and a session id: download, save under `<dir>/brand/`, render from there.
 *     If the download fails: a warning, then step 4.
 *  4. `<dir>/brand/brand.json` when it exists (offline, or after a failed download).
 *  5. The defaults.
 * It never fails a render because of the network; only a `--brand` that cannot be read is an error.
 *
 * @param {{
 *   dir: string,
 *   sessionId?: string | null,
 *   client?: { brand?: Function, asset?: Function } | null,
 *   brandPath?: string | null,
 *   fetchEnabled?: boolean,
 *   log?: import('./log.mjs').Logger,
 * }} o
 * @returns {Promise<ResolvedBrand>}
 */
export async function resolveBrand({
	dir,
	sessionId,
	client,
	brandPath,
	fetchEnabled = true,
	log,
}) {
	/** @param {ResolvedBrand} b @param {ResolvedBrand['source']} source @param {string} description */
	const named = (b, source, description) => ({ ...b, source, description });
	const defaults = (
		/** @type {ResolvedBrand['source']} */ source,
		/** @type {string} */ description
	) => {
		const spec = normalizeBrand({});
		return {
			spec,
			assetFiles: /** @type {Map<string, string>} */ (new Map()),
			source,
			description,
			hash: brandHash(spec, new Map()),
			dir: null,
		};
	};
	if (brandPath) {
		const b = loadBrandAt(brandPath, { log, source: 'override' });
		return named(b, 'override', `${brandPath} (--brand), the server was not asked`);
	}
	if (!fetchEnabled) return defaults('disabled', 'the default look (--no-brand)');
	let failure = '';
	if (client && sessionId) {
		try {
			const b = await fetchBrand(client, sessionId, dir, { log });
			if (b)
				return named(
					b,
					'server',
					`downloaded from the server, saved in ${sessionBrandDir(dir)}`
				);
		} catch (err) {
			failure = err instanceof Error ? err.message.split('\n')[0] : String(err);
			log?.warn(
				`Could not download the brand (${failure}); using the copy in the session folder if there is one, else the default look.`
			);
		}
	}
	try {
		const saved = loadBrand(dir, { log });
		if (saved)
			return named(
				saved,
				'session',
				`the copy saved in ${sessionBrandDir(dir)}${failure ? ' (the server could not be reached)' : ' (offline)'}`
			);
	} catch (err) {
		log?.warn(
			`The saved brand could not be read (${err instanceof Error ? err.message : err}); using the default look.`
		);
	}
	return defaults('default', 'the default look (no brand found)');
}

/** Blend two #RRGGBB colours: `t` of the way from a to b. @param {string} a @param {string} b @param {number} t */
export function mixHex(a, b, t) {
	const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
	const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
	return `#${pa
		.map((v, i) =>
			Math.round(v + (pb[i] - v) * t)
				.toString(16)
				.padStart(2, '0')
		)
		.join('')
		.toUpperCase()}`;
}

// Template ----------------------------------------------------------------------------------

/**
 * @param {any} obj @param {string} dotted
 */
const hasKey = (obj, dotted) => {
	let cur = obj;
	for (const k of dotted.split('.')) {
		if (!isObj(cur) || !(k in cur) || cur[k] === undefined) return false;
		cur = cur[k];
	}
	return true;
};

/**
 * Lay a brand over a loaded template. Order of precedence, lowest first: the built-in
 * defaults, the brand, then the keys the owner's own template file sets explicitly.
 * Maps colours (accent, background, panel, text), the speaker palette, the font, and the
 * intro and outro lengths. Returns a copy.
 *
 * @param {any} tpl a loaded template
 * @param {BrandSpec} spec
 * @param {any} explicit what the owner's template file set (the raw parsed file), or {}
 * @param {{ log?: import('./log.mjs').Logger }} [opts]
 */
export function applyBrand(tpl, spec, explicit = {}, { log } = {}) {
	/** @type {any} */
	const out = JSON.parse(JSON.stringify(tpl));
	const b = spec.brand;
	for (const key of /** @type {const} */ (['background', 'panel', 'text'])) {
		if (!hasKey(explicit, key)) out[key] = b[key];
	}
	if (!hasKey(explicit, 'accent')) out.accent = b.accent;
	// The accent tints the outline of the speaker tiles and the ring around each avatar. The
	// built-in accent changes nothing, so an empty brand looks exactly as it always did.
	if (
		b.accent !== DEFAULT_BRAND.brand.accent &&
		!hasKey(explicit, 'accent') &&
		!hasKey(explicit, 'panel_border')
	) {
		out.panel_border = mixHex(out.panel_border, b.accent, 0.45);
	}
	if (b.palette.length > 0 && !hasKey(explicit, 'palette')) out.palette = [...b.palette];
	if (!hasKey(explicit, 'title.seconds')) out.title.seconds = spec.scenes.intro.seconds;
	if (!hasKey(explicit, 'outro.seconds')) out.outro.seconds = spec.scenes.outro.seconds;
	if (b.font !== 'sans' && !hasKey(explicit, 'font') && !hasKey(explicit, 'font_file')) {
		const f = resolveBrandFont(b.font);
		if (f) {
			out.font = f.family;
			out.font_file = f.bold;
			out.regular_font_file = f.regular;
		} else {
			log?.warn(
				`The brand font "${b.font}" is not installed here; using the template's font (${out.font}).`
			);
		}
	}
	return out;
}
