import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	ASSET_LIMITS,
	BRAND_FONTS,
	BRAND_LIMITS,
	DEFAULT_BRAND,
	MAX_BASE64_LENGTH,
	SCENE_NAMES,
	assetRefs,
	checkAssetBytes,
	clearAssetRefs,
	cleanAssetName,
	decodeBase64Capped,
	defaultBrand,
	expandTokens,
	isColor,
	layerRect,
	normalizeBrand,
	sniffImage,
	validateAssetUpload,
	type BrandSpec,
} from '../lib/releases/brand.js';
import { b64, jpeg, png, webp, webpExtended, webpLossless } from './helpers/brand-images.js';

/** Any JSON at all, including hostile shapes. */
const anyJson = fc.jsonValue({ maxDepth: 5 });
/** Specs that look almost right, with out-of-range numbers and bad colours mixed in. */
const wobblyNumber = fc.oneof(
	fc.double({ noNaN: false }),
	fc.integer(),
	fc.string(),
	fc.constant(null)
);
const wobblyColor = fc.oneof(
	fc.string(),
	fc.constant('#12ab9F'),
	fc.constant('#fff'),
	fc.integer()
);
const wobblyLayer = fc.record(
	{
		id: fc.oneof(fc.string(), fc.constantFrom('a', 'b', 'l_1'), fc.integer()),
		type: fc.constantFrom('image', 'text', 'box', 'video', 7),
		x: wobblyNumber,
		y: wobblyNumber,
		w: wobblyNumber,
		h: wobblyNumber,
		opacity: wobblyNumber,
		size: wobblyNumber,
		radius: wobblyNumber,
		color: wobblyColor,
		fill: wobblyColor,
		text: fc.oneof(fc.string({ maxLength: 400 }), fc.integer()),
		asset: fc.oneof(fc.string(), fc.constant(null), fc.constant('a_1')),
		weight: fc.string(),
		align: fc.string(),
		fit: fc.string(),
		portrait: fc.oneof(
			fc.constant(null),
			fc.record({ x: wobblyNumber, y: wobblyNumber, w: wobblyNumber, h: wobblyNumber })
		),
		extra: fc.string(),
	},
	{ requiredKeys: [] }
);
const wobblySpec = fc.record(
	{
		version: fc.integer(),
		brand: fc.record(
			{
				name: fc.string({ maxLength: 120 }),
				accent: wobblyColor,
				background: wobblyColor,
				panel: wobblyColor,
				text: wobblyColor,
				font: fc.string(),
				palette: fc.array(wobblyColor, { maxLength: 20 }),
				logo: fc.oneof(fc.string(), fc.constant(null)),
				background_image: fc.oneof(fc.string(), fc.constant(null)),
				background_dim: wobblyNumber,
			},
			{ requiredKeys: [] }
		),
		scenes: fc.record(
			{
				intro: fc.record(
					{ seconds: wobblyNumber, layers: fc.array(wobblyLayer, { maxLength: 30 }) },
					{ requiredKeys: [] }
				),
				main: fc.record(
					{ layers: fc.array(wobblyLayer, { maxLength: 30 }) },
					{ requiredKeys: [] }
				),
				outro: fc.record(
					{ seconds: wobblyNumber, layers: fc.array(wobblyLayer, { maxLength: 30 }) },
					{ requiredKeys: [] }
				),
			},
			{ requiredKeys: [] }
		),
	},
	{ requiredKeys: [] }
);

const within = (v: number, lo: number, hi: number) => v >= lo && v <= hi;

function expectValid(s: BrandSpec) {
	expect(s.version).toBe(1);
	for (const c of [s.brand.accent, s.brand.background, s.brand.panel, s.brand.text])
		expect(c).toMatch(/^#[0-9A-F]{6}$/);
	expect(s.brand.palette.length).toBeLessThanOrEqual(BRAND_LIMITS.paletteSize);
	for (const c of s.brand.palette) expect(isColor(c)).toBe(true);
	expect(BRAND_FONTS).toContain(s.brand.font);
	expect(s.brand.name.length).toBeLessThanOrEqual(BRAND_LIMITS.nameLength);
	expect(within(s.brand.background_dim, 0, BRAND_LIMITS.dimMax)).toBe(true);
	expect(within(s.scenes.intro.seconds, 1, 10)).toBe(true);
	expect(within(s.scenes.outro.seconds, 1, 10)).toBe(true);
	for (const name of SCENE_NAMES) {
		const layers = s.scenes[name].layers;
		expect(layers.length).toBeLessThanOrEqual(BRAND_LIMITS.layersPerScene);
		const ids = layers.map((l) => l.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const l of layers) {
			expect(l.id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
			for (const r of [l, ...(l.portrait ? [l.portrait] : [])]) {
				expect(within(r.x, 0, 100) && within(r.y, 0, 100)).toBe(true);
				expect(within(r.w, 1, 100) && within(r.h, 1, 100)).toBe(true);
			}
			expect(within(l.opacity, 0, 1)).toBe(true);
			if (l.type === 'text') {
				expect(l.text.length).toBeLessThanOrEqual(BRAND_LIMITS.textLength);
				expect(within(l.size, 1, 30)).toBe(true);
				expect(l.color).toMatch(/^#[0-9A-F]{6}$/);
				expect(['normal', 'bold']).toContain(l.weight);
				expect(['left', 'center', 'right']).toContain(l.align);
			}
			if (l.type === 'box') {
				expect(l.fill).toMatch(/^#[0-9A-F]{6}$/);
				expect(within(l.radius, 0, 50)).toBe(true);
			}
			if (l.type === 'image') {
				expect(['contain', 'cover']).toContain(l.fit);
				expect(within(l.radius, 0, 50)).toBe(true);
			}
		}
	}
}

describe('normalizeBrand', () => {
	it('property: never throws on arbitrary JSON, and the result is always within the limits', () => {
		fc.assert(
			fc.property(anyJson, (input) => expectValid(normalizeBrand(input))),
			{ numRuns: 300 }
		);
	});

	it('property: nearly right specs with wild values still come out valid', () => {
		fc.assert(
			fc.property(wobblySpec, (input) => expectValid(normalizeBrand(input))),
			{ numRuns: 300 }
		);
	});

	it('property: it is idempotent', () => {
		fc.assert(
			fc.property(fc.oneof(anyJson, wobblySpec), (input) => {
				const once = normalizeBrand(input);
				expect(normalizeBrand(once)).toEqual(once);
				expect(normalizeBrand(JSON.parse(JSON.stringify(once)))).toEqual(once);
			}),
			{ numRuns: 300 }
		);
	});

	it('does not throw on things that are not JSON', () => {
		const cyclic: any = {};
		cyclic.brand = cyclic;
		for (const v of [undefined, null, NaN, 5, 'x', [], cyclic, () => 1, Symbol('x'), 10n])
			expect(() => normalizeBrand(v)).not.toThrow();
	});

	it('an empty object is a valid, default-looking brand', () => {
		expect(normalizeBrand({})).toEqual(defaultBrand());
		expect(normalizeBrand(undefined)).toEqual(defaultBrand());
	});

	it('drops unknown keys at every level', () => {
		const out: any = normalizeBrand({
			evil: 1,
			brand: { accent: '#112233', evil: 1 },
			scenes: {
				main: { evil: 1, layers: [{ type: 'box', evil: 1, fill: '#ABCDEF', script: 'x' }] },
				extra: { layers: [] },
			},
		});
		expect(out.evil).toBeUndefined();
		expect(out.brand.evil).toBeUndefined();
		expect(out.scenes.extra).toBeUndefined();
		expect(out.scenes.main.evil).toBeUndefined();
		expect(out.scenes.main.layers[0].evil).toBeUndefined();
		expect(out.scenes.main.layers[0].script).toBeUndefined();
		expect(out.scenes.main.layers[0].fill).toBe('#ABCDEF');
		// a box carries none of the text or image fields
		expect(out.scenes.main.layers[0].text).toBeUndefined();
		expect(out.scenes.main.layers[0].asset).toBeUndefined();
	});

	it('accepts only #RRGGBB colours', () => {
		const out = normalizeBrand({
			brand: {
				accent: '#abc',
				background: 'red',
				panel: 'url(javascript:1)',
				text: '#aabbcc',
				palette: ['#112233', 'nope', '#FFF', '#a1b2c3'],
			},
		});
		expect(out.brand.accent).toBe(DEFAULT_BRAND.brand.accent);
		expect(out.brand.background).toBe(DEFAULT_BRAND.brand.background);
		expect(out.brand.panel).toBe(DEFAULT_BRAND.brand.panel);
		expect(out.brand.text).toBe('#AABBCC');
		expect(out.brand.palette).toEqual(['#112233', '#A1B2C3']);
	});

	it('clamps numbers', () => {
		const out = normalizeBrand({
			brand: { background_dim: 7 },
			scenes: {
				intro: {
					seconds: 99,
					layers: [{ type: 'text', x: -5, y: 500, w: 0, h: 1e9, size: 99, opacity: 3 }],
				},
				outro: { seconds: -1, layers: [] },
			},
		});
		expect(out.brand.background_dim).toBe(0.9);
		expect(out.scenes.intro.seconds).toBe(10);
		expect(out.scenes.outro.seconds).toBe(1);
		const l: any = out.scenes.intro.layers[0];
		expect([l.x, l.y, l.w, l.h, l.size, l.opacity]).toEqual([0, 100, 1, 100, 30, 1]);
	});

	it('keeps at most 12 layers and makes every id unique', () => {
		const many = Array.from({ length: 30 }, (_, i) => ({
			type: 'box',
			id: i % 3 ? 'same' : '',
		}));
		const out = normalizeBrand({ scenes: { main: { layers: many } } });
		expect(out.scenes.main.layers).toHaveLength(12);
		const ids = out.scenes.main.layers.map((l) => l.id);
		expect(new Set(ids).size).toBe(12);
		// the first holder of an id keeps it
		expect(ids[1]).toBe('same');
	});

	it('gives a duplicate a new id that no later layer already holds', () => {
		const out = normalizeBrand({
			scenes: {
				main: {
					layers: [
						{ type: 'box', id: 'x' },
						{ type: 'box', id: 'x' },
						{ type: 'box', id: 'l_1' },
					],
				},
			},
		});
		expect(out.scenes.main.layers.map((l) => l.id)).toEqual(['x', 'l_2', 'l_1']);
	});

	it('limits ids to 40 safe characters and text to 200', () => {
		const out: any = normalizeBrand({
			scenes: {
				main: {
					layers: [
						{ type: 'text', id: 'a'.repeat(41), text: 'x'.repeat(500) },
						{ type: 'text', id: '<img onerror=1>' },
					],
				},
			},
		});
		expect(out.scenes.main.layers[0].id).toBe('l_1');
		expect(out.scenes.main.layers[0].text).toHaveLength(200);
		expect(out.scenes.main.layers[1].id).toBe('l_2');
	});

	it('drops layers of an unknown type and a bad portrait', () => {
		const out: any = normalizeBrand({
			scenes: {
				main: {
					layers: [
						{ type: 'video' },
						'x',
						null,
						{ type: 'box', portrait: 'wide' },
						{ type: 'box', portrait: { x: 1, y: 2, w: 3, h: 4 } },
					],
				},
			},
		});
		expect(out.scenes.main.layers).toHaveLength(2);
		expect(out.scenes.main.layers[0].portrait).toBeNull();
		expect(out.scenes.main.layers[1].portrait).toEqual({ x: 1, y: 2, w: 3, h: 4 });
	});

	it('takes asset ids only in a safe shape', () => {
		const out = normalizeBrand({
			brand: { logo: 'a_1234', background_image: '../../etc/passwd' },
			scenes: { main: { layers: [{ type: 'image', asset: 'a b' }] } },
		});
		expect(out.brand.logo).toBe('a_1234');
		expect(out.brand.background_image).toBeNull();
		expect((out.scenes.main.layers[0] as any).asset).toBeNull();
	});

	it('only takes a known font', () => {
		expect(normalizeBrand({ brand: { font: 'comic' } }).brand.font).toBe('sans');
		expect(normalizeBrand({ brand: { font: 'condensed' } }).brand.font).toBe('condensed');
	});
});

describe('the defaults are the spec', () => {
	it('matches the spec value by value', () => {
		const d = defaultBrand();
		expect(d.brand).toEqual({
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
		});
		expect(d.scenes.intro.seconds).toBe(3);
		expect(d.scenes.outro.seconds).toBe(3);
		expect(d.scenes.main.layers).toEqual([]);
	});

	it('the intro has a {title} text layer and a {date} text layer', () => {
		const [title, date] = DEFAULT_BRAND.scenes.intro.layers as any[];
		expect(title).toMatchObject({
			type: 'text',
			text: '{title}',
			x: 10,
			y: 38,
			w: 80,
			h: 14,
			size: 8,
			weight: 'bold',
			align: 'center',
		});
		expect(date).toMatchObject({
			type: 'text',
			text: '{date}',
			x: 10,
			y: 54,
			w: 80,
			h: 8,
			size: 4,
			align: 'center',
			color: '#8A93A6',
		});
	});

	it('the outro says Recorded with SpaceBot', () => {
		expect(DEFAULT_BRAND.scenes.outro.layers).toHaveLength(1);
		expect(DEFAULT_BRAND.scenes.outro.layers[0]).toMatchObject({
			type: 'text',
			text: 'Recorded with SpaceBot',
			x: 10,
			y: 44,
			w: 80,
			h: 12,
			size: 6,
			align: 'center',
		});
	});

	it('the defaults are stable under normalising and cannot be changed by accident', () => {
		expect(normalizeBrand(DEFAULT_BRAND)).toEqual(DEFAULT_BRAND);
		expect(Object.isFrozen(DEFAULT_BRAND)).toBe(true);
		expect(Object.isFrozen(DEFAULT_BRAND.scenes.intro.layers[0])).toBe(true);
		const copy = defaultBrand();
		copy.scenes.main.layers.push(copy.scenes.intro.layers[0]);
		expect(defaultBrand().scenes.main.layers).toEqual([]);
	});
});

describe('layerRect and expandTokens', () => {
	const layer: any = {
		x: 1,
		y: 2,
		w: 3,
		h: 4,
		portrait: { x: 10, y: 20, w: 30, h: 40 },
	};
	it('uses the portrait rectangle only for 9:16 and only when there is one', () => {
		expect(layerRect(layer, false)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
		expect(layerRect(layer, true)).toEqual({ x: 10, y: 20, w: 30, h: 40 });
		expect(layerRect({ ...layer, portrait: null }, true)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
	});

	it('fills the three tokens, everywhere they occur', () => {
		expect(
			expandTokens('{brand}: {title} ({date}) {title}', {
				title: 'Show',
				date: 'Today',
				brand: 'Us',
			})
		).toBe('Us: Show (Today) Show');
	});

	it('does not expand a token inside a value, and leaves unknown ones alone', () => {
		expect(expandTokens('{title}', { title: '{date}', date: 'x' })).toBe('{date}');
		expect(expandTokens('{nope} {Title}', { title: 'T' })).toBe('{nope} {Title}');
		expect(expandTokens('{title}{date}{brand}', {})).toBe('');
	});

	it('property: text without braces is unchanged', () => {
		fc.assert(
			fc.property(
				fc.string().filter((s) => !s.includes('{')),
				(s) => {
					expect(expandTokens(s, { title: 'a', date: 'b', brand: 'c' })).toBe(s);
				}
			)
		);
	});
});

describe('asset references', () => {
	const spec = normalizeBrand({
		brand: { logo: 'a_logo', background_image: 'a_bg' },
		scenes: {
			intro: {
				layers: [
					{ type: 'image', asset: 'a_logo' },
					{ type: 'image', asset: 'a_two' },
				],
			},
			outro: { layers: [{ type: 'image', asset: 'a_logo' }] },
		},
	});
	it('lists every place an image is used', () => {
		expect(assetRefs(spec).sort()).toEqual(['a_bg', 'a_logo', 'a_two']);
	});
	it('clears only the references that match', () => {
		const next = clearAssetRefs(spec, (id) => id === 'a_logo');
		expect(assetRefs(next).sort()).toEqual(['a_bg', 'a_two']);
		expect(next.brand.logo).toBeNull();
		expect((next.scenes.intro.layers[0] as any).asset).toBeNull();
		// the input is untouched
		expect(spec.brand.logo).toBe('a_logo');
	});
});

describe('image uploads', () => {
	it('reads the type and size from the bytes, not from any claim', () => {
		expect(sniffImage(png(300, 200))).toEqual({ mime: 'image/png', width: 300, height: 200 });
		expect(sniffImage(jpeg(1024, 768))).toEqual({
			mime: 'image/jpeg',
			width: 1024,
			height: 768,
		});
		expect(sniffImage(webp(640, 480))).toEqual({ mime: 'image/webp', width: 640, height: 480 });
		expect(sniffImage(webpLossless(321, 123))).toEqual({
			mime: 'image/webp',
			width: 321,
			height: 123,
		});
		expect(sniffImage(webpExtended(4000, 3000))).toEqual({
			mime: 'image/webp',
			width: 4000,
			height: 3000,
		});
	});

	it('refuses SVG, GIF, scripts and an animated WebP even with an image name', () => {
		const text = (s: string) => new TextEncoder().encode(s.padEnd(64, ' '));
		expect(sniffImage(text('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
		expect(sniffImage(text('GIF89a'))).toBeNull();
		expect(sniffImage(text('<script>alert(1)</script>'))).toBeNull();
		expect(sniffImage(webpExtended(10, 10, 0x02))).toBeNull();
		expect(sniffImage(new Uint8Array(0))).toBeNull();
		expect(sniffImage(Uint8Array.from([0x89, 0x50]))).toBeNull();
		// a PNG signature with the header cut short
		expect(sniffImage(png(1, 1).slice(0, 20))).toBeNull();
	});

	it('property: sniffing never throws on random bytes', () => {
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 200 }), (b) => {
				sniffImage(b);
			})
		);
	});

	it('property: a PNG, JPEG or WebP header gives back the size it was made with', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 16000 }),
				fc.integer({ min: 1, max: 16000 }),
				(w, h) => {
					expect(sniffImage(png(w, h))).toMatchObject({ width: w, height: h });
					expect(sniffImage(jpeg(w, h))).toMatchObject({ width: w, height: h });
					expect(sniffImage(webp(w & 0x3fff, h & 0x3fff))).toMatchObject({
						width: w & 0x3fff,
						height: h & 0x3fff,
					});
					expect(
						sniffImage(webpLossless(w & 0x3fff || 1, h & 0x3fff || 1))
					).toMatchObject({
						width: w & 0x3fff || 1,
						height: h & 0x3fff || 1,
					});
				}
			)
		);
	});

	it('enforces the byte and pixel limits', () => {
		expect(checkAssetBytes(png(4096, 4096))).toMatchObject({ ok: true, mime: 'image/png' });
		expect(checkAssetBytes(png(4097, 10))).toEqual({ ok: false, error: 'dimensions' });
		expect(checkAssetBytes(png(10, 4097))).toEqual({ ok: false, error: 'dimensions' });
		expect(checkAssetBytes(png(0, 10))).toEqual({ ok: false, error: 'badImage' });
		expect(checkAssetBytes(new Uint8Array(0))).toEqual({ ok: false, error: 'empty' });
		const big = new Uint8Array(ASSET_LIMITS.bytes + 1);
		big.set(png(10, 10));
		expect(checkAssetBytes(big)).toEqual({ ok: false, error: 'tooBig' });
		const exact = new Uint8Array(ASSET_LIMITS.bytes);
		exact.set(png(10, 10));
		expect(checkAssetBytes(exact).ok).toBe(true);
		expect(checkAssetBytes(new Uint8Array(50))).toEqual({ ok: false, error: 'unsupported' });
	});

	it('validateAssetUpload stores the sniffed type and ignores a lying claim', () => {
		const ok = validateAssetUpload({
			name: 'C:\\pics\\logo.png',
			data: b64(jpeg(200, 100)),
			claimedMime: 'image/png',
		});
		expect(ok).toMatchObject({
			ok: true,
			name: 'logo.png',
			mime: 'image/jpeg',
			width: 200,
			height: 100,
		});
		// a data URL prefix is accepted
		expect(
			validateAssetUpload({ name: 'a', data: 'data:image/png;base64,' + b64(png(5, 5)) })
		).toMatchObject({ ok: true, mime: 'image/png' });
	});

	it('refuses an SVG by claim and by content, and bad base64', () => {
		const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>'.padEnd(64, ' '));
		expect(
			validateAssetUpload({ name: 'a.svg', data: svg, claimedMime: 'image/svg+xml' })
		).toEqual({
			ok: false,
			error: 'unsupported',
		});
		expect(validateAssetUpload({ name: 'a.png', data: svg, claimedMime: 'image/png' })).toEqual(
			{
				ok: false,
				error: 'unsupported',
			}
		);
		expect(validateAssetUpload({ name: 'a.png', data: '!!not base64!!' })).toEqual({
			ok: false,
			error: 'badImage',
		});
		expect(
			validateAssetUpload({ name: 'a.gif', data: b64(png(1, 1)), claimedMime: 'image/gif' })
		).toEqual({
			ok: false,
			error: 'unsupported',
		});
	});

	it('refuses too much text before decoding it', () => {
		const huge = 'A'.repeat(MAX_BASE64_LENGTH + 1);
		expect(decodeBase64Capped(huge)).toBe('tooBig');
		expect(validateAssetUpload({ name: 'a', data: huge })).toEqual({
			ok: false,
			error: 'tooBig',
		});
		// and the real largest file still fits under the cap
		expect(btoa('x'.repeat(ASSET_LIMITS.bytes)).length).toBeLessThanOrEqual(MAX_BASE64_LENGTH);
	});

	it('cleans names', () => {
		expect(cleanAssetName('../../etc/passwd')).toBe('passwd');
		expect(cleanAssetName('a\u0000b\nc')).toBe('abc');
		expect(cleanAssetName('x'.repeat(300))).toHaveLength(ASSET_LIMITS.nameLength);
		expect(cleanAssetName('')).toBe('image');
		expect(cleanAssetName(undefined)).toBe('image');
	});
});
