/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	BRAND_LIMITS,
	DEFAULT_BRAND,
	applyBrand,
	brandHash,
	expandTokens,
	fetchBrand,
	isDefaultScene,
	layerRect,
	loadBrand,
	loadBrandAt,
	normalizeBrand,
	referencedAssets,
	resolveBrand,
	sniffImage,
} from '../../scripts/recorder-agent/lib/brand.mjs';
import {
	measureText,
	resolveBrandFont,
	wrapText,
} from '../../scripts/recorder-agent/lib/fonts.mjs';
import { fitText } from '../../scripts/recorder-agent/lib/brand-draw.mjs';
import { ServerClient, NullClient } from '../../scripts/recorder-agent/lib/client.mjs';
import { renderSession } from '../../scripts/recorder-agent/lib/render.mjs';
import { loadTemplateInfo, resolveFontFile } from '../../scripts/recorder-agent/lib/template.mjs';
import { Canvas } from '../../scripts/recorder-agent/lib/png.mjs';
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
import {
	makeBackgroundPng,
	makeLogoPng,
	sampleSpec,
	writeSampleBrand,
} from '../../scripts/recorder-agent/testing/make-brand-sample.mjs';
import { main } from '../../scripts/recorder-agent/cli.mjs';
import { normalizeBrand as serverNormalize } from '$lib/releases/brand';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const hasLibx264 =
	hasFfmpeg &&
	/libx264/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout.toString());
const hasFont = resolveFontFile({}) !== null;
const canRender = hasLibx264 && hasFont;

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-brand-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
const fresh = (name = 'd') => {
	const dir = path.join(tmp, `${name}-${++counter}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
};

/** A solid-colour PNG. */
function solid(color: string, w = 64, h = 64) {
	const c = new Canvas(w, h);
	c.fill(color);
	return c.toPng();
}

/** A logger that remembers what it was told. */
function memoryLog() {
	const lines: string[] = [];
	return {
		lines,
		info: (m: string) => lines.push(`INFO ${m}`),
		warn: (m: string) => lines.push(`WARN ${m}`),
		debug: () => {},
		error: (m: string) => lines.push(`ERROR ${m}`),
	};
}

// normalizeBrand -------------------------------------------------------------------------

/** Every rule of the spec, checked on a normalised brand. */
function expectInLimits(spec: any) {
	const HEX = /^#[0-9A-F]{6}$/;
	expect(spec.version).toBe(1);
	const b = spec.brand;
	expect(Array.from(b.name).length).toBeLessThanOrEqual(BRAND_LIMITS.maxName);
	for (const k of ['accent', 'background', 'panel', 'text']) expect(b[k]).toMatch(HEX);
	expect(['sans', 'serif', 'mono', 'rounded', 'condensed']).toContain(b.font);
	expect(b.palette.length).toBeLessThanOrEqual(9);
	for (const c of b.palette) expect(c).toMatch(HEX);
	expect(b.background_dim).toBeGreaterThanOrEqual(0);
	expect(b.background_dim).toBeLessThanOrEqual(0.9);
	for (const id of [b.logo, b.background_image])
		expect(id === null || /^[\w-]{1,40}$/.test(id)).toBe(true);
	for (const scene of ['intro', 'outro']) {
		expect(spec.scenes[scene].seconds).toBeGreaterThanOrEqual(1);
		expect(spec.scenes[scene].seconds).toBeLessThanOrEqual(10);
	}
	for (const scene of ['intro', 'main', 'outro']) {
		const layers = spec.scenes[scene].layers;
		expect(layers.length).toBeLessThanOrEqual(12);
		expect(new Set(layers.map((l: any) => l.id)).size).toBe(layers.length);
		for (const l of layers) {
			expect(l.id).toMatch(/^[\w-]{1,40}$/);
			expect(['image', 'text', 'box']).toContain(l.type);
			for (const r of [l, l.portrait].filter(Boolean)) {
				for (const k of ['x', 'y', 'w', 'h']) {
					expect(Number.isFinite(r[k])).toBe(true);
					expect(r[k]).toBeGreaterThanOrEqual(0);
					expect(r[k]).toBeLessThanOrEqual(100);
				}
			}
			expect(l.opacity).toBeGreaterThanOrEqual(0);
			expect(l.opacity).toBeLessThanOrEqual(1);
			if (l.type === 'text') {
				expect(Array.from(l.text).length).toBeLessThanOrEqual(200);
				expect(l.size).toBeGreaterThanOrEqual(1);
				expect(l.size).toBeLessThanOrEqual(30);
				expect(l.color).toMatch(HEX);
				expect(['normal', 'bold']).toContain(l.weight);
				expect(['left', 'center', 'right']).toContain(l.align);
			}
			if (l.type === 'box') expect(l.fill).toMatch(HEX);
			if (l.type === 'image') {
				expect(['contain', 'cover']).toContain(l.fit);
				expect(l.asset === null || /^[\w-]{1,40}$/.test(l.asset)).toBe(true);
			}
			if (l.type !== 'text') {
				expect(l.radius).toBeGreaterThanOrEqual(0);
				expect(l.radius).toBeLessThanOrEqual(50);
			}
		}
	}
}

describe('normalizeBrand', () => {
	it('turns nothing, junk and an empty object into the default look', () => {
		const dflt = normalizeBrand({});
		for (const junk of [undefined, null, 5, 'x', true, [], [1, 2], () => 1, { scenes: 3 }])
			expect(normalizeBrand(junk)).toEqual(dflt);
		expect(dflt.brand).toEqual({ ...DEFAULT_BRAND.brand });
		expect(dflt.scenes.intro.seconds).toBe(3);
		expect(dflt.scenes.outro.seconds).toBe(3);
		expect(dflt.scenes.main.layers).toEqual([]);
		// The defaults from the spec.
		const [title, date] = dflt.scenes.intro.layers;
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
			text: '{date}',
			x: 10,
			y: 54,
			w: 80,
			h: 8,
			size: 4,
			align: 'center',
			color: '#8A93A6',
		});
		expect(dflt.scenes.outro.layers[0]).toMatchObject({
			text: 'Recorded with SpaceBot',
			x: 10,
			y: 44,
			w: 80,
			h: 12,
			size: 6,
			align: 'center',
		});
		expect(isDefaultScene(dflt.scenes.intro.layers, 'intro', dflt.brand)).toBe(true);
	});

	it('clamps numbers, drops unknown keys and bad layers, and keeps the good parts', () => {
		const spec = normalizeBrand({
			evil: 1,
			brand: {
				name: `  ${'N'.repeat(80)}  `,
				accent: '#abcdef',
				background: 'red',
				font: 'comic',
				palette: ['#112233', 'nope', 5, '#445566', ...Array(20).fill('#778899')],
				logo: '../../etc/passwd',
				background_image: 'bg_1',
				background_dim: 4,
			},
			scenes: {
				intro: {
					seconds: 99,
					layers: [
						{
							type: 'text',
							text: 'hi',
							x: -5,
							y: 120,
							w: 500,
							h: 'x',
							size: 99,
							opacity: 7,
							junk: 1,
						},
						{ type: 'laser' },
						'not a layer',
						{ type: 'image', asset: 'a_1', fit: 'stretch', radius: 90 },
						{ type: 'box', fill: 'blue', radius: -2 },
					],
				},
				main: { layers: Array.from({ length: 30 }, () => ({ type: 'box' })) },
				outro: { seconds: 0 },
			},
		});
		expectInLimits(spec);
		expect(spec.brand.name).toBe('N'.repeat(58)); // cut at 60 characters, then trimmed
		expect(spec.brand.accent).toBe('#ABCDEF');
		expect(spec.brand.background).toBe('#0D0F14');
		expect(spec.brand.font).toBe('sans');
		expect(spec.brand.palette).toHaveLength(9);
		expect(spec.brand.palette.slice(0, 2)).toEqual(['#112233', '#445566']);
		expect(spec.brand.logo).toBeNull();
		expect(spec.brand.background_image).toBe('bg_1');
		expect(spec.brand.background_dim).toBe(0.9);
		expect(spec.scenes.intro.seconds).toBe(10);
		expect(spec.scenes.outro.seconds).toBe(1);
		expect(spec.scenes.intro.layers.map((l: any) => l.type)).toEqual(['text', 'image', 'box']);
		expect(spec.scenes.intro.layers[0]).toMatchObject({
			x: 0,
			y: 100,
			w: 100,
			h: 20,
			size: 30,
			opacity: 1,
		});
		expect(spec.scenes.intro.layers[0]).not.toHaveProperty('junk');
		expect(spec.scenes.intro.layers[1]).toMatchObject({
			asset: 'a_1',
			fit: 'contain',
			radius: 50,
		});
		expect(spec.scenes.main.layers).toHaveLength(12);
		expect(spec).not.toHaveProperty('evil');
	});

	it('gives every layer a unique id, keeps good ids, and reads portrait rectangles', () => {
		const spec = normalizeBrand({
			scenes: {
				main: {
					layers: [
						{ id: 'a', type: 'box' },
						{ id: 'a', type: 'box' },
						{ id: 'bad id!', type: 'box' },
						{ type: 'box', portrait: { x: 50, y: 60, w: 20 } },
						{ type: 'box', portrait: 'no' },
					],
				},
			},
		});
		const ids = spec.scenes.main.layers.map((l: any) => l.id);
		expect(ids[0]).toBe('a');
		expect(new Set(ids).size).toBe(5);
		expect(spec.scenes.main.layers[3].portrait).toEqual({ x: 50, y: 60, w: 20, h: 20 });
		expect(spec.scenes.main.layers[4].portrait).toBeNull();
	});

	it('an explicitly empty scene stays empty; a missing one takes the default', () => {
		const spec = normalizeBrand({ scenes: { intro: { layers: [] } } });
		expect(spec.scenes.intro.layers).toEqual([]);
		expect(spec.scenes.outro.layers).toHaveLength(1);
	});

	it('never throws, always lands in the limits, and is idempotent (any JSON, and hostile values)', () => {
		const weird = fc.oneof(
			fc.constant(NaN),
			fc.constant(Infinity),
			fc.constant(-Infinity),
			fc.double(),
			fc.integer(),
			fc.string(),
			fc.string({ unit: 'binary' }),
			fc.constantFrom(
				'#ABCDEF',
				'#abc',
				'bold',
				'center',
				'image',
				'text',
				'box',
				'contain',
				'cover',
				'serif',
				'a_1',
				'{title}'
			),
			fc.constant(null),
			fc.constant(undefined),
			fc.boolean(),
			fc.array(fc.string(), { maxLength: 3 })
		);
		const rectArb = fc.record({ x: weird, y: weird, w: weird, h: weird }, { requiredKeys: [] });
		const layerArb = fc.record(
			{
				id: weird,
				type: fc.constantFrom('image', 'text', 'box', 'x'),
				...Object.fromEntries(
					[
						'x',
						'y',
						'w',
						'h',
						'opacity',
						'asset',
						'fit',
						'radius',
						'text',
						'size',
						'color',
						'weight',
						'align',
						'fill',
					].map((k) => [k, weird])
				),
				portrait: fc.oneof(rectArb, weird),
			},
			{ requiredKeys: [] }
		);
		const sceneArb = fc.record(
			{ seconds: weird, layers: fc.oneof(fc.array(layerArb, { maxLength: 16 }), weird) },
			{ requiredKeys: [] }
		);
		const brandArb = fc.record(
			Object.fromEntries(
				[
					'name',
					'accent',
					'background',
					'panel',
					'text',
					'font',
					'palette',
					'logo',
					'background_image',
					'background_dim',
				].map((k) => [k, weird])
			),
			{ requiredKeys: [] }
		);
		const specArb = fc.oneof(
			fc.jsonValue(),
			fc.anything(),
			fc.record(
				{
					brand: fc.oneof(brandArb, weird),
					scenes: fc.oneof(
						fc.record(
							{ intro: sceneArb, main: sceneArb, outro: sceneArb },
							{ requiredKeys: [] }
						),
						weird
					),
				},
				{ requiredKeys: [] }
			)
		);
		fc.assert(
			fc.property(specArb, (input) => {
				const once = normalizeBrand(input);
				// The agent's normaliser is a twin of the server's: same answer for every input.
				expect(once).toEqual(serverNormalize(input));
				expectInLimits(once);
				expect(normalizeBrand(once)).toEqual(once);
				expect(normalizeBrand(JSON.parse(JSON.stringify(once)))).toEqual(once);
				// What the brand uses can always be listed and hashed.
				expect(() => referencedAssets(once)).not.toThrow();
				expect(brandHash(once, new Map())).toMatch(/^[0-9a-f]{40}$/);
			}),
			{ numRuns: 400 }
		);
	});
});

describe('layerRect and tokens', () => {
	const logo = { x: 4, y: 4, w: 12, h: 12, portrait: null };

	it('is a percent of the canvas, from the top left (16:9)', () => {
		expect(layerRect(logo, false)).toEqual({ x: 77, y: 43, w: 230, h: 130 });
		expect(layerRect({ x: 0, y: 0, w: 100, h: 100, portrait: null }, false)).toEqual({
			x: 0,
			y: 0,
			w: 1920,
			h: 1080,
		});
	});

	it('uses the landscape rectangle in a 9:16 video when there is no portrait one', () => {
		expect(layerRect(logo, true)).toEqual({ x: 43, y: 77, w: 130, h: 230 });
	});

	it('uses the portrait rectangle in 9:16 and ignores it in 16:9', () => {
		const l = { ...logo, portrait: { x: 70, y: 90, w: 25, h: 8 } };
		expect(layerRect(l, true)).toEqual({ x: 756, y: 1728, w: 270, h: 154 });
		expect(layerRect(l, false)).toEqual(layerRect(logo, false));
	});

	it('takes any canvas size, keeps touching layers touching, and clips to the picture', () => {
		const a = layerRect({ x: 0, y: 0, w: 33.3, h: 10, portrait: null }, false, {
			width: 1000,
			height: 500,
		});
		const b = layerRect({ x: 33.3, y: 0, w: 66.7, h: 10, portrait: null }, false, {
			width: 1000,
			height: 500,
		});
		expect(a.x + a.w).toBe(b.x);
		expect(b.x + b.w).toBe(1000);
		expect(layerRect({ x: 90, y: 90, w: 50, h: 50, portrait: null }, false)).toEqual({
			x: 1728,
			y: 972,
			w: 192,
			h: 108,
		});
		expect(layerRect({ x: 50, y: 50, w: 0, h: 10, portrait: null }, false)).toBeNull();
	});

	it('expands {title}, {date} and {brand} everywhere and nothing else', () => {
		const v = { title: 'T', date: 'D', brand: 'B' };
		expect(expandTokens('{brand}: {title} on {date} - {title}', v)).toBe('B: T on D - T');
		expect(expandTokens('{other} {Title} {{title}}', v)).toBe('{other} {Title} {T}');
		// A value that looks like a token is not expanded again.
		expect(expandTokens('{title}', { title: '{brand}', brand: 'B' })).toBe('{brand}');
		expect(expandTokens('{title}', {})).toBe('');
	});
});

// Fonts and text fitting ------------------------------------------------------------------

describe.skipIf(!hasFont)('text measuring and wrapping', () => {
	const file = resolveFontFile({});

	it('measures real glyph widths (wider text is wider, space is narrower than M)', () => {
		expect(measureText('iiiiiiii', 40, file)).toBeLessThan(measureText('MMMMMMMM', 40, file));
		expect(measureText('', 40, file)).toBe(0);
		expect(measureText('MM', 80, file)).toBeCloseTo(measureText('MM', 40, file) * 2, 3);
		// Without a readable font it still answers.
		expect(measureText('abcd', 10, '/nope.ttf')).toBeGreaterThan(0);
	});

	it('wraps so that no line is wider than the box (unless one character already is)', () => {
		fc.assert(
			fc.property(
				fc.string({ unit: 'binary', maxLength: 120 }),
				fc.integer({ min: 60, max: 900 }),
				(text, width) => {
					const lines = wrapText(text.replace(/[\u0000-\u001F]/g, ' '), 40, file, width);
					for (const line of lines)
						if (Array.from(line).length > 1)
							expect(measureText(line, 40, file)).toBeLessThanOrEqual(width + 0.001);
					// Nothing but spaces is lost.
					expect(lines.join('').replace(/\s/g, '')).toBe(
						text.replace(/[\u0000-\u001F]/g, ' ').replace(/\s/g, '')
					);
				}
			),
			{ numRuns: 150 }
		);
	});

	it('keeps only the lines that fit the height and ends the last one in ...', () => {
		const text = 'word '.repeat(60);
		const lines = fitText(text, 40, file, 400, 48, 100);
		expect(lines).toHaveLength(2);
		expect(lines[1].endsWith('...')).toBe(true);
		expect(measureText(lines[1], 40, file)).toBeLessThanOrEqual(400);
		expect(fitText('short', 40, file, 400, 48, 100)).toEqual(['short']);
		// A box shorter than one line still gets one.
		expect(fitText(text, 40, file, 400, 48, 10)).toHaveLength(1);
	});
});

// Files: fetching, storing, loading, precedence -------------------------------------------

const LOGO = makeLogoPng(64);

function brandWithLogo(extra: any = {}) {
	return {
		version: 1,
		brand: { name: 'Fake Guild', logo: 'logo_1', ...extra.brand },
		scenes: {
			main: {
				layers: [{ id: 'l1', type: 'image', x: 1, y: 1, w: 10, h: 10, asset: 'logo_1' }],
			},
			...extra.scenes,
		},
	};
}

/** A client that answers from memory. */
function fakeClient({
	spec = brandWithLogo(),
	assets = { logo_1: LOGO },
	failBrand = false,
	failAssets = [] as string[],
} = {}) {
	const calls = { brand: 0, asset: [] as string[] };
	return {
		calls,
		async brand(_sid: string) {
			calls.brand++;
			if (failBrand) throw new Error('connection refused');
			return {
				spec,
				assets: Object.entries(assets).map(([id, bytes]) => ({
					id,
					name: `${id}.png`,
					mime: 'image/png',
					bytes: (bytes as Buffer).length,
					url: `/api/recorder/agent/assets/${id}`,
				})),
			};
		},
		async asset(id: string) {
			calls.asset.push(id);
			if (failAssets.includes(id)) throw new Error('HTTP 500');
			return (assets as any)[id];
		},
	};
}

describe('fetching and storing a brand', () => {
	it('downloads the spec and each picture into <dir>/brand and renders from those files', async () => {
		const dir = fresh();
		const client = fakeClient();
		const log = memoryLog();
		const b = await resolveBrand({ dir, sessionId: 's1', client, log });
		expect(b.source).toBe('server');
		expect(b.description).toMatch(/downloaded from the server/);
		expect(b.spec.brand.name).toBe('Fake Guild');
		expect(fs.existsSync(path.join(dir, 'brand', 'brand.json'))).toBe(true);
		const saved = path.join(dir, 'brand', 'assets', 'logo_1.png');
		expect(fs.readFileSync(saved).equals(LOGO)).toBe(true);
		expect(b.assetFiles.get('logo_1')).toBe(saved);
		// brand.json is the normalised spec, so it can be read back and edited.
		expect(JSON.parse(fs.readFileSync(path.join(dir, 'brand', 'brand.json'), 'utf8'))).toEqual(
			b.spec
		);
		expect(log.lines.filter((l) => l.startsWith('WARN'))).toEqual([]);
	});

	it('renders offline from the saved copy when there is no server connection', async () => {
		const dir = fresh();
		const online = await resolveBrand({ dir, sessionId: 's1', client: fakeClient() });
		for (const client of [undefined, null, new NullClient()]) {
			const offline = await resolveBrand({ dir, sessionId: 's1', client });
			expect(offline.source).toBe('session');
			expect(offline.hash).toBe(online.hash);
			expect(offline.description).toMatch(/offline/);
		}
		expect(loadBrand(dir)?.spec).toEqual(online.spec);
		expect(loadBrand(fresh())).toBeNull();
	});

	it('uses the defaults when there is neither a connection nor a saved copy', async () => {
		const b = await resolveBrand({ dir: fresh(), sessionId: 's1', client: null });
		expect(b.source).toBe('default');
		expect(b.spec).toEqual(normalizeBrand({}));
		expect(b.assetFiles.size).toBe(0);
	});

	it('--no-brand ignores the server and the saved copy', async () => {
		const dir = fresh();
		await resolveBrand({ dir, sessionId: 's1', client: fakeClient() });
		const client = fakeClient();
		const b = await resolveBrand({ dir, sessionId: 's1', client, fetchEnabled: false });
		expect(b.source).toBe('disabled');
		expect(b.spec).toEqual(normalizeBrand({}));
		expect(client.calls.brand).toBe(0);
	});

	it('--brand renders from that folder or file and never asks the server', async () => {
		const dir = fresh();
		const where = path.join(fresh('brandsrc'), 'mine');
		writeSampleBrand(where);
		const client = fakeClient();
		for (const brandPath of [where, path.join(where, 'brand.json')]) {
			const b = await resolveBrand({ dir, sessionId: 's1', client, brandPath });
			expect(b.source).toBe('override');
			expect(b.spec.brand.name).toBe('Moonlit Guild');
			expect([...b.assetFiles.keys()].sort()).toEqual(['bg', 'logo']);
		}
		expect(client.calls.brand).toBe(0);
		expect(fs.existsSync(path.join(dir, 'brand'))).toBe(false);
		await expect(resolveBrand({ dir, brandPath: path.join(tmp, 'nowhere') })).rejects.toThrow(
			/No brand file/
		);
	});

	it('accepts a hand-written YAML brand with a picture next to it', () => {
		const where = fresh('yaml');
		fs.mkdirSync(path.join(where, 'assets'));
		fs.writeFileSync(path.join(where, 'assets', 'mark.png'), LOGO);
		fs.writeFileSync(
			path.join(where, 'brand.yaml'),
			'brand:\n  name: Yaml Club\nscenes:\n  main:\n    layers:\n      - {type: image, asset: mark, x: 2, y: 2, w: 10, h: 10}\n'
		);
		const b = loadBrandAt(where);
		expect(b.spec.brand.name).toBe('Yaml Club');
		expect(b.assetFiles.has('mark')).toBe(true);
		expect(b.spec.scenes.main.layers[0].asset).toBe('mark');
	});

	it('a failed download warns and falls back to the saved copy, or the defaults; it never throws', async () => {
		const dir = fresh();
		const log = memoryLog();
		let b = await resolveBrand({
			dir,
			sessionId: 's1',
			client: fakeClient({ failBrand: true }),
			log,
		});
		expect(b.source).toBe('default');
		expect(
			log.lines.some((l) =>
				/^WARN Could not download the brand \(connection refused\)/.test(l)
			)
		).toBe(true);
		await resolveBrand({ dir, sessionId: 's1', client: fakeClient() });
		log.lines.length = 0;
		b = await resolveBrand({
			dir,
			sessionId: 's1',
			client: fakeClient({ failBrand: true }),
			log,
		});
		expect(b.source).toBe('session');
		expect(b.spec.brand.name).toBe('Fake Guild');
		expect(b.description).toMatch(/could not be reached/);
		expect(log.lines.some((l) => /^WARN/.test(l))).toBe(true);
	});

	it('a picture that cannot be downloaded is skipped (its layer draws nothing); an earlier copy is kept', async () => {
		const dir = fresh();
		const log = memoryLog();
		let b = await resolveBrand({
			dir,
			sessionId: 's1',
			client: fakeClient({ failAssets: ['logo_1'] }),
			log,
		});
		expect(b.source).toBe('server');
		expect(b.spec.brand.name).toBe('Fake Guild');
		expect(b.assetFiles.size).toBe(0);
		expect(
			log.lines.some((l) =>
				/logo_1 not downloaded \(HTTP 500\); layers that use it draw nothing/.test(l)
			)
		).toBe(true);
		await resolveBrand({ dir, sessionId: 's1', client: fakeClient() });
		log.lines.length = 0;
		b = await resolveBrand({
			dir,
			sessionId: 's1',
			client: fakeClient({ failAssets: ['logo_1'] }),
			log,
		});
		expect(b.assetFiles.has('logo_1')).toBe(true);
		expect(log.lines.some((l) => /using the copy saved earlier/.test(l))).toBe(true);
	});

	it('refuses pictures whose bytes are not what the server says, that are too big, or have an unsafe id', async () => {
		const dir = fresh();
		const big = Buffer.concat([LOGO, Buffer.alloc(BRAND_LIMITS.maxAssetBytes)]);
		const spec = brandWithLogo({
			scenes: {
				main: {
					layers: ['logo_1', 'liar', 'huge', '../evil'].map((asset, i) => ({
						id: `l${i}`,
						type: 'image',
						asset,
					})),
				},
			},
		});
		const client = fakeClient({
			spec,
			assets: {
				logo_1: LOGO,
				liar: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
				huge: big,
				'../evil': LOGO,
			} as any,
		});
		const log = memoryLog();
		const b = await resolveBrand({ dir, sessionId: 's1', client, log });
		expect([...b.assetFiles.keys()]).toEqual(['logo_1']);
		expect(fs.readdirSync(path.join(dir, 'brand', 'assets'))).toEqual(['logo_1.png']);
		expect(log.lines.some((l) => /liar.*not a image\/png picture/.test(l))).toBe(true);
		expect(log.lines.some((l) => /huge.*over 1 MB/.test(l))).toBe(true);
		expect(client.calls.asset).not.toContain('../evil');
		expect(fs.existsSync(path.join(dir, 'brand', 'evil.png'))).toBe(false);
	});

	it('only downloads pictures the brand uses, and removes ones it stopped using', async () => {
		const dir = fresh();
		const client = fakeClient({ assets: { logo_1: LOGO, spare: solid('#00FF00') } as any });
		await fetchBrand(client, 's1', dir);
		expect(client.calls.asset).toEqual(['logo_1']);
		fs.writeFileSync(path.join(dir, 'brand', 'assets', 'stale.png'), LOGO);
		await fetchBrand(client, 's1', dir);
		expect(fs.readdirSync(path.join(dir, 'brand', 'assets'))).toEqual(['logo_1.png']);
	});

	it('loading ignores picture files that are not pictures', () => {
		const where = fresh('junk');
		fs.mkdirSync(path.join(where, 'assets'));
		fs.writeFileSync(path.join(where, 'brand.json'), '{}');
		fs.writeFileSync(path.join(where, 'assets', 'fake.png'), 'not a png at all, really');
		fs.writeFileSync(path.join(where, 'assets', 'ok.png'), LOGO);
		const log = memoryLog();
		expect([...loadBrandAt(where, { log }).assetFiles.keys()]).toEqual(['ok']);
		expect(log.lines.some((l) => /fake\.png skipped/.test(l))).toBe(true);
		expect(sniffImage(LOGO)).toBe('image/png');
		expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
		expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
		expect(sniffImage(Buffer.from('GIF89a......'))).toBeNull();
	});

	it('the hash changes when a picture changes, and when the spec changes', () => {
		const where = fresh('hash');
		writeSampleBrand(where);
		const a = loadBrandAt(where);
		fs.writeFileSync(path.join(where, 'assets', 'logo.png'), makeLogoPng(256, '#00FF88'));
		const b = loadBrandAt(where);
		expect(b.hash).not.toBe(a.hash);
		const spec = sampleSpec();
		spec.brand.name = 'Other';
		fs.writeFileSync(path.join(where, 'brand.json'), JSON.stringify(spec));
		expect(loadBrandAt(where).hash).not.toBe(b.hash);
		expect(loadBrandAt(where).hash).toBe(loadBrandAt(where).hash);
	});
});

describe('the real client against the fake server', () => {
	it('fetches the brand JSON and the picture bytes with the agent token', async () => {
		const server = new FakeRecorderServer();
		await server.listen();
		try {
			server.brands.set('sess-1', {
				spec: brandWithLogo(),
				assets: [
					{
						id: 'logo_1',
						name: 'logo.png',
						mime: 'image/png',
						bytes: LOGO.length,
						url: '/x',
					},
				],
			});
			server.assets.set('logo_1', LOGO);
			const client = new ServerClient({
				baseUrl: server.url,
				token: server.token,
				retries: 0,
			});
			const dir = fresh();
			const b = await resolveBrand({ dir, sessionId: 'sess-1', client });
			expect(b.source).toBe('server');
			expect(fs.readFileSync(b.assetFiles.get('logo_1')).equals(LOGO)).toBe(true);
			// A session the server knows nothing about gets the default brand, not an error.
			const none = await resolveBrand({ dir: fresh(), sessionId: 'unknown', client });
			expect(none.spec).toEqual(normalizeBrand({}));
			// A wrong token: a warning and the fallback, not a failure.
			const bad = new ServerClient({ baseUrl: server.url, token: 'wrong-token', retries: 0 });
			const log = memoryLog();
			const fallback = await resolveBrand({
				dir: fresh(),
				sessionId: 'sess-1',
				client: bad,
				log,
			});
			expect(fallback.source).toBe('default');
			expect(log.lines.some((l) => /^WARN Could not download the brand/.test(l))).toBe(true);
			await expect(client.asset('missing')).rejects.toThrow(/404/);
		} finally {
			await server.close();
		}
	});

	it('a dead server does not fail the resolve', async () => {
		const server = new FakeRecorderServer();
		await server.listen();
		const url = server.url;
		await server.close();
		const client = new ServerClient({ baseUrl: url, token: 'x', retries: 0, timeoutMs: 500 });
		const b = await resolveBrand({ dir: fresh(), sessionId: 's', client, log: memoryLog() });
		expect(b.source).toBe('default');
	});
});

describe('how a brand lays over a template', () => {
	const userDir = () => {
		const d = fresh('tpl');
		return d;
	};
	const brand = normalizeBrand({
		brand: {
			accent: '#FF0000',
			background: '#102030',
			panel: '#203040',
			text: '#EEEEEE',
			palette: ['#111111', '#222222'],
			font: 'serif',
		},
		scenes: { intro: { seconds: 6 }, outro: { seconds: 7 } },
	});

	it('the brand beats the built-in defaults', () => {
		const { tpl, explicit } = loadTemplateInfo('default', { userDir: userDir() });
		expect(explicit).toEqual({});
		const out = applyBrand(tpl, brand, explicit);
		expect(out.background).toBe('#102030');
		expect(out.panel).toBe('#203040');
		expect(out.text).toBe('#EEEEEE');
		expect(out.palette).toEqual(['#111111', '#222222']);
		expect(out.title.seconds).toBe(6);
		expect(out.outro.seconds).toBe(7);
		expect(out.accent).toBe('#FF0000');
		expect(out.panel_border).not.toBe(tpl.panel_border); // tinted by the accent
		// The original is not changed.
		expect(tpl.background).toBe('#0D0F14');
	});

	it('the keys the owner set in their own template beat the brand', () => {
		const dir = userDir();
		fs.writeFileSync(
			path.join(dir, 'mine.yaml'),
			"background: '#AA0000'\npalette: ['#00AA00']\ntitle:\n  seconds: 5\nfont: Courier\n"
		);
		const { tpl, explicit } = loadTemplateInfo('mine', { userDir: dir });
		const out = applyBrand(tpl, brand, explicit);
		expect(out.background).toBe('#AA0000');
		expect(out.palette).toEqual(['#00AA00']);
		expect(out.title.seconds).toBe(5);
		expect(out.font).toBe('Courier');
		expect(out.font_file).toBe(tpl.font_file);
		// What they did not set comes from the brand.
		expect(out.panel).toBe('#203040');
		expect(out.outro.seconds).toBe(7);
	});

	it('a template copied whole from the default does not hide the brand', () => {
		const dir = userDir();
		const whole = fs.readFileSync(
			new URL('../../scripts/recorder-agent/templates/default.yaml', import.meta.url),
			'utf8'
		);
		fs.writeFileSync(path.join(dir, 'default.yaml'), whole);
		const { tpl, explicit } = loadTemplateInfo('default', { userDir: dir });
		expect(explicit).toEqual({});
		expect(applyBrand(tpl, brand, explicit).background).toBe('#102030');
	});

	it('maps the font to an installed family, or keeps the template font with a warning', () => {
		const { tpl, explicit } = loadTemplateInfo('default', { userDir: userDir() });
		for (const font of ['serif', 'mono', 'condensed', 'rounded']) {
			const log = memoryLog();
			const out = applyBrand(tpl, normalizeBrand({ brand: { font } }), explicit, { log });
			const found = resolveBrandFont(font);
			if (found) {
				expect(out.font).toBe(found.family);
				expect(fs.existsSync(out.font_file)).toBe(true);
				expect(log.lines).toEqual([]);
			} else {
				expect(out.font).toBe(tpl.font);
				expect(out.font_file).toBe(tpl.font_file);
				expect(log.lines.some((l) => l.startsWith('WARN') && l.includes(font))).toBe(true);
			}
		}
		// sans is the template's own font.
		expect(applyBrand(tpl, normalizeBrand({}), explicit).font).toBe(tpl.font);
	});

	it('the default brand changes nothing at all', () => {
		const { tpl, explicit } = loadTemplateInfo('default', { userDir: userDir() });
		const { accent, ...rest } = applyBrand(tpl, normalizeBrand({}), explicit);
		expect(accent).toBe('#4ECDC4');
		expect(rest).toEqual(tpl);
	});
});

// CLI ------------------------------------------------------------------------------------

describe('render flags', () => {
	function cli(argv: string[]) {
		const out: string[] = [];
		const err: string[] = [];
		return main(argv, {
			env: { HOME: tmp },
			stdout: (t: string) => out.push(t),
			stderr: (t: string) => err.push(t),
		}).then((code: number) => ({ code, out: out.join(''), err: err.join('') }));
	}

	it('refuses --brand together with --no-brand', async () => {
		const r = await cli(['render', fresh(), '--brand', 'x', '--no-brand']);
		expect(r.code).not.toBe(0);
		expect(r.err).toMatch(/--brand and --no-brand cannot be used together/);
	});

	it.skipIf(!hasFfmpeg)(
		'names a --brand path that does not exist, before doing any work',
		async () => {
			const dir = fresh();
			buildSyntheticSession(dir, {
				durationMs: 1000,
				speakers: [{ user_id: '1', name: 'A', freq: 300, bursts: [[0, 500]] }],
			});
			const r = await cli(['render', dir, '--brand', path.join(tmp, 'no-such-brand')]);
			expect(r.code).not.toBe(0);
			expect(r.err).toMatch(/No brand file at .*no-such-brand/);
			expect(fs.existsSync(path.join(dir, 'audio-mix.mp3'))).toBe(false);
		}
	);

	it('lists the flags in the usage text', async () => {
		const r = await cli(['render', '--help']);
		expect(r.out + r.err).toMatch(/--brand FILE-OR-DIR \| --no-brand/);
	});
});

// Real renders ----------------------------------------------------------------------------

describe.skipIf(!canRender)('render with a brand (real ffmpeg)', () => {
	const INTRO_S = 2;
	const CONTENT_S = 4;
	const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
	const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

	function region(file: string, t: number, r: { x: number; y: number; w: number; h: number }) {
		const raw = execFileSync('ffmpeg', [
			'-v',
			'error',
			'-ss',
			String(t),
			'-i',
			file,
			'-frames:v',
			'1',
			'-vf',
			`crop=${r.w}:${r.h}:${r.x}:${r.y}`,
			'-f',
			'rawvideo',
			'-pix_fmt',
			'rgb24',
			'-',
		]);
		const n = raw.length / 3;
		const mean = [0, 0, 0];
		for (let i = 0; i < raw.length; i += 3)
			for (let c = 0; c < 3; c++) mean[c] += raw[i + c] / n;
		return { mean, raw };
	}
	function frame(file: string, t: number) {
		return execFileSync(
			'ffmpeg',
			[
				'-v',
				'error',
				'-ss',
				String(t),
				'-i',
				file,
				'-frames:v',
				'1',
				'-f',
				'rawvideo',
				'-pix_fmt',
				'rgb24',
				'-',
			],
			{ maxBuffer: 64 * 1024 * 1024 }
		);
	}
	/** How many pixels of a region are near a colour. */
	function near(file: string, t: number, r: any, color: number[], tol = 70) {
		const { raw } = region(file, t, r);
		let count = 0;
		for (let i = 0; i < raw.length; i += 3)
			if (dist([raw[i], raw[i + 1], raw[i + 2]], color) < tol) count++;
		return count;
	}
	/** A 6x6 patch at the middle of a rectangle. */
	const centre = (r: any) => ({
		x: r.x + Math.floor(r.w / 2) - 3,
		y: r.y + Math.floor(r.h / 2) - 3,
		w: 6,
		h: 6,
	});
	const SIZES = {
		'16x9': { portrait: false, canvas: { width: 1920, height: 1080 }, file: 'video-16x9.mp4' },
		'9x16': { portrait: true, canvas: { width: 1080, height: 1920 }, file: 'video-9x16.mp4' },
	};

	function session(name: string, opts: any = {}) {
		const dir = fresh(name);
		buildSyntheticSession(dir, {
			durationMs: CONTENT_S * 1000,
			title: opts.title ?? 'Weekly sync',
			speakers: opts.speakers ?? [
				{ user_id: '111', name: 'Alice', freq: 300, bursts: [[200, 1500]] },
				{ user_id: '222', name: 'Bob', freq: 500, bursts: [[2000, 3500]] },
			],
		});
		return dir;
	}
	const rendering = (dir: string, extra: any = {}) => {
		const log = memoryLog();
		return renderSession(dir, { encoder: 'libx264', keepWork: true, log, ...extra }).then(
			(files) => ({ files, log })
		);
	};
	const writeBrand = (spec: any, assets: Record<string, Buffer>) => {
		const where = fresh('brand');
		fs.mkdirSync(path.join(where, 'assets'));
		fs.writeFileSync(path.join(where, 'brand.json'), JSON.stringify(spec));
		for (const [id, bytes] of Object.entries(assets))
			fs.writeFileSync(path.join(where, 'assets', `${id}.png`), bytes);
		return where;
	};

	const MAGENTA = '#FF00FF';
	const logoLayer = {
		id: 'logo',
		type: 'image',
		asset: 'logo',
		x: 80,
		y: 2,
		w: 15,
		h: 15,
		portrait: { x: 3, y: 86, w: 20, h: 10 },
		fit: 'contain',
		radius: 50,
	};
	const boxLayer = {
		id: 'box',
		type: 'box',
		x: 40,
		y: 88,
		w: 10,
		h: 6,
		portrait: { x: 40, y: 80, w: 20, h: 4 },
		fill: '#00FF00',
		opacity: 1,
		radius: 0,
	};
	const mainText = {
		id: 'hello',
		type: 'text',
		text: 'HELLO',
		x: 2,
		y: 40,
		w: 30,
		h: 12,
		portrait: { x: 5, y: 44, w: 40, h: 8 },
		size: 6,
		color: '#00FFFF',
		weight: 'bold',
		align: 'center',
	};
	const introText = {
		id: 'intro1',
		type: 'text',
		text: 'BRAND INTRO {brand}',
		x: 10,
		y: 8,
		w: 80,
		h: 14,
		size: 7,
		color: '#FFFF00',
		weight: 'bold',
		align: 'center',
	};
	const outroText = {
		id: 'out1',
		type: 'text',
		text: 'SEE YOU',
		x: 10,
		y: 70,
		w: 80,
		h: 14,
		size: 7,
		color: '#FF8800',
		weight: 'bold',
		align: 'center',
	};
	const brandSpec = (logoColor = MAGENTA) => ({
		spec: {
			brand: { name: 'Test Club' },
			scenes: {
				intro: { seconds: INTRO_S, layers: [introText] },
				main: { layers: [logoLayer, boxLayer, mainText] },
				outro: { seconds: 2, layers: [outroText] },
			},
		},
		assets: { logo: solid(logoColor) },
	});

	let dir: string;
	let brandDir: string;
	let result: Awaited<ReturnType<typeof rendering>>;

	beforeAll(async () => {
		dir = session('branded');
		const b = brandSpec();
		brandDir = writeBrand(b.spec, b.assets);
		result = await rendering(dir, { brand: brandDir, outputs: ['video16x9', 'video9x16'] });
	}, 240_000);

	it('says which brand it used', () => {
		expect(result.log.lines.find((l) => l.startsWith('INFO Brand:'))).toContain('(--brand)');
		expect(result.files.map((f) => f.name).sort()).toEqual([
			'video-16x9.mp4',
			'video-9x16.mp4',
		]);
	});

	for (const [key, cfg] of Object.entries(SIZES)) {
		describe(key, () => {
			const file = () => path.join(dir, cfg.file);
			const mainAt = INTRO_S + 3; // after Bob's bubble time; no captions in this session anyway

			it('puts the logo where the spec says, and rounds it', () => {
				const rect = layerRect(logoLayer, cfg.portrait, cfg.canvas);
				expect(dist(region(file(), mainAt, centre(rect)).mean, hex(MAGENTA))).toBeLessThan(
					45
				);
				// Not at the other orientation's place.
				const other = layerRect(logoLayer, !cfg.portrait, cfg.canvas);
				expect(near(file(), mainAt, centre(other), hex(MAGENTA), 60)).toBe(0);
				// radius 50 on a square fit is a circle: the corner of the fitted square is not logo.
				const side = Math.min(rect.w, rect.h);
				const corner = {
					x: rect.x + Math.floor((rect.w - side) / 2) + 2,
					y: rect.y + Math.floor((rect.h - side) / 2) + 2,
					w: 4,
					h: 4,
				};
				expect(near(file(), mainAt, corner, hex(MAGENTA), 60)).toBe(0);
			});

			it('fills a box and draws text in its rectangle, and only there', () => {
				const box = layerRect(boxLayer, cfg.portrait, cfg.canvas);
				expect(dist(region(file(), mainAt, centre(box)).mean, hex('#00FF00'))).toBeLessThan(
					45
				);
				const text = layerRect(mainText, cfg.portrait, cfg.canvas);
				expect(near(file(), mainAt, text, hex('#00FFFF'))).toBeGreaterThan(150);
				const above = { x: text.x, y: Math.max(0, text.y - 30), w: text.w, h: 20 };
				expect(near(file(), mainAt, above, hex('#00FFFF'))).toBe(0);
			});

			it('shows the brand text on the intro card instead of the default title', () => {
				const text = layerRect(introText, cfg.portrait, cfg.canvas);
				expect(near(file(), 1.0, text, hex('#FFFF00'))).toBeGreaterThan(300);
				const { width, height } = cfg.canvas;
				const defaultTitle = {
					x: Math.round(width * 0.1),
					y: Math.round(height * 0.38),
					w: Math.round(width * 0.8),
					h: Math.round(height * 0.14),
				};
				expect(near(file(), 1.0, defaultTitle, hex('#F2F4F8'), 50)).toBe(0);
				// No speaker dots either: the owner designed this card.
				expect(
					near(
						file(),
						1.0,
						{
							x: 0,
							y: Math.round(height * 0.6),
							w: width,
							h: Math.round(height * 0.05),
						},
						hex('#FF6B6B'),
						50
					)
				).toBe(0);
			});

			it('shows the brand text on the outro card', () => {
				const text = layerRect(outroText, cfg.portrait, cfg.canvas);
				const at = INTRO_S + CONTENT_S + 1.0;
				expect(near(file(), at, text, hex('#FF8800'))).toBeGreaterThan(200);
				expect(
					near(
						file(),
						at,
						{
							x: 0,
							y: Math.round(cfg.canvas.height * 0.4),
							w: cfg.canvas.width,
							h: Math.round(cfg.canvas.height * 0.1),
						},
						hex('#F2F4F8'),
						50
					)
				).toBe(0);
			});
		});
	}

	it('uses the brand intro length', () => {
		const out = execFileSync('ffprobe', [
			'-v',
			'error',
			'-show_entries',
			'format=duration',
			'-of',
			'default=nw=1:nk=1',
			path.join(dir, 'video-16x9.mp4'),
		]).toString();
		expect(Math.abs(Number(out) - (INTRO_S + CONTENT_S + 2))).toBeLessThan(0.4);
	});

	it('keeps finished segments when the brand is the same and re-renders when a logo changes', async () => {
		const same = await rendering(dir, { brand: brandDir, outputs: ['video16x9'] });
		expect(same.log.lines.filter((l) => /already rendered/.test(l))).toHaveLength(1);
		const b = brandSpec('#00FF55');
		const changed = writeBrand(b.spec, b.assets);
		const again = await rendering(dir, { brand: changed, outputs: ['video16x9'] });
		expect(again.log.lines.filter((l) => /already rendered/.test(l))).toHaveLength(0);
		const rect = layerRect(logoLayer, false, SIZES['16x9'].canvas);
		expect(
			dist(
				region(path.join(dir, 'video-16x9.mp4'), INTRO_S + 3, centre(rect)).mean,
				hex('#00FF55')
			)
		).toBeLessThan(45);
	}, 240_000);

	it('a default brand draws the intro and outro where the template always did', async () => {
		const plain = session('plain');
		const a = await rendering(plain, { outputs: ['video16x9'] });
		expect(a.log.lines.find((l) => l.startsWith('INFO Brand:'))).toMatch(/default look/);
		const file = path.join(plain, 'video-16x9.mp4');
		// Title in the template's place (44% down), subtitle below, one dot per speaker at 62%.
		const text = { x: 480, y: Math.round(1080 * 0.38), w: 960, h: Math.round(1080 * 0.2) };
		expect(near(file, 1.5, text, hex('#F2F4F8'), 60)).toBeGreaterThan(300);
		expect(
			near(
				file,
				1.5,
				{ x: 0, y: Math.round(1080 * 0.58), w: 1920, h: Math.round(1080 * 0.08) },
				hex('#FF6B6B'),
				50
			)
		).toBeGreaterThan(200);
		expect(
			near(
				file,
				3 + CONTENT_S + 1.5,
				{ x: 480, y: Math.round(1080 * 0.4), w: 960, h: Math.round(1080 * 0.1) },
				hex('#F2F4F8'),
				60
			)
		).toBeGreaterThan(300);
		// A brand file that is exactly the defaults gives the same picture, frame for frame.
		const explicit = writeBrand(normalizeBrand({}), {});
		const b = await rendering(plain, { outputs: ['video16x9'], brand: explicit, force: true });
		expect(b.log.lines.find((l) => l.startsWith('INFO Brand:'))).toContain('(--brand)');
		const again = path.join(plain, 'video-16x9.mp4');
		for (const t of [1.5, 3 + 2, 3 + CONTENT_S + 1.5])
			expect(frame(again, t).equals(frame(file, t))).toBe(true);
	}, 240_000);

	it('the brand colours, and a template of the owner, reach the picture', async () => {
		const d = session('colours');
		const where = writeBrand({ brand: { background: '#123456', panel: '#654321' } }, {});
		await rendering(d, { brand: where, outputs: ['video16x9'] });
		const file = path.join(d, 'video-16x9.mp4');
		expect(
			dist(region(file, 1.5, { x: 10, y: 10, w: 8, h: 8 }).mean, hex('#123456'))
		).toBeLessThan(10);
		// The owner's template names its own background: it wins over the brand.
		const userTemplateDir = fresh('usertpl');
		fs.writeFileSync(path.join(userTemplateDir, 'mine.yaml'), "background: '#400000'\n");
		const d2 = session('colours2');
		await rendering(d2, {
			brand: where,
			template: 'mine',
			userTemplateDir,
			outputs: ['video16x9'],
		});
		expect(
			dist(
				region(path.join(d2, 'video-16x9.mp4'), 1.5, { x: 10, y: 10, w: 8, h: 8 }).mean,
				hex('#400000')
			)
		).toBeLessThan(10);
	}, 240_000);

	it('draws a cover-fitted background picture, darkened', async () => {
		const d = session('bgimg');
		const where = writeBrand(
			{ brand: { background_image: 'bg', background_dim: 0.5 } },
			{ bg: solid('#C8C8C8', 80, 40) }
		);
		await rendering(d, { brand: where, outputs: ['video16x9', 'video9x16'] });
		for (const f of ['video-16x9.mp4', 'video-9x16.mp4']) {
			// 200 grey, half darkened: about 100, everywhere on the card (no stretching gaps).
			const m = region(path.join(d, f), 1.5, { x: 4, y: 4, w: 8, h: 8 }).mean;
			expect(Math.abs(m[0] - 100)).toBeLessThan(14);
		}
	}, 240_000);

	it('survives quotes, colons, percent signs, backslashes, braces, emoji and very long text', async () => {
		const nasty = [
			`it's "quoted": 100% {title} %{pts} \\n \\\\ \${x} ';rm -rf /;'`,
			'emoji \u{1F389}\u{1F680} and ́ combining',
			`${'W'.repeat(190)}`,
			'a\nb\n\nc\td',
			'[a=b,c];d:e',
		];
		const layer = (text: string, i: number, scene: string) => ({
			id: `n${scene}${i}`,
			type: 'text',
			text,
			x: 5,
			y: 5 + i * 14,
			w: 90,
			h: 12,
			size: 4,
			color: '#FF00AA',
			weight: i % 2 ? 'bold' : 'normal',
			align: (['left', 'center', 'right'] as const)[i % 3],
		});
		const d = session('nasty', {
			title: `Q&A: it's "100%" {brand} %{pts}\\`,
			speakers: [
				{
					user_id: '111',
					name: `Bob's "100%": {x} \\ %{pts}`,
					freq: 300,
					bursts: [[200, 1500]],
				},
			],
		});
		const where = writeBrand(
			{
				brand: { name: `Nasty's "Club" 50%: {x}\\` },
				scenes: {
					intro: { seconds: 2, layers: nasty.map((t, i) => layer(t, i, 'i')) },
					main: { layers: nasty.map((t, i) => layer(t, i, 'm')) },
					outro: { seconds: 2, layers: [layer('{brand} {title}', 0, 'o')] },
				},
			},
			{}
		);
		const r = await rendering(d, { brand: where, outputs: ['video16x9'] });
		expect(r.log.lines.filter((l) => /^(WARN|ERROR)/.test(l))).toEqual([]);
		const file = path.join(d, 'video-16x9.mp4');
		expect(fs.statSync(file).size).toBeGreaterThan(1000);
		const pink = hex('#FF00AA');
		// Each layer drew something inside its own rectangle, and nothing leaked out below the last one.
		const rect = (i: number) => layerRect(layer('', i, 'm'), false, SIZES['16x9'].canvas);
		for (const i of [0, 2, 4])
			expect(near(file, INTRO_S + 3, rect(i), pink, 90)).toBeGreaterThan(20);
		const below = { x: 0, y: rect(4).y + rect(4).h + 4, w: 1920, h: 60 };
		expect(near(file, INTRO_S + 3, below, pink, 90)).toBe(0);
		// The 190-character word is cut into lines and drawn within its rectangle.
		const r2 = rect(2);
		expect(
			near(
				file,
				INTRO_S + 3,
				{ x: r2.x + r2.w, y: r2.y, w: 1920 - r2.x - r2.w, h: r2.h },
				pink,
				90
			)
		).toBe(0);
	}, 240_000);

	it('an image layer whose picture is missing draws nothing and does not stop the render', async () => {
		const d = session('missing');
		const where = writeBrand(
			{
				scenes: {
					main: {
						layers: [
							{ id: 'x', type: 'image', asset: 'gone', x: 2, y: 2, w: 20, h: 20 },
						],
					},
				},
			},
			{}
		);
		const r = await rendering(d, { brand: where, outputs: ['video16x9'] });
		expect(r.log.lines.some((l) => /picture gone is not available/.test(l))).toBe(true);
		expect(fs.existsSync(path.join(d, 'video-16x9.mp4'))).toBe(true);
	}, 240_000);

	it('the sample brand renders in both shapes', async () => {
		const d = session('sample');
		const where = fresh('samplebrand');
		writeSampleBrand(where);
		expect(makeBackgroundPng().length).toBeGreaterThan(1000);
		const r = await rendering(d, { brand: where, outputs: ['video16x9', 'video9x16'] });
		// (A machine without a serif font warns and falls back; that is not a failure.)
		expect(r.log.lines.filter((l) => /^(WARN|ERROR)/.test(l) && !/brand font/.test(l))).toEqual(
			[]
		);
		expect(r.files.filter((f) => f.kind.startsWith('video'))).toHaveLength(2);
	}, 240_000);
});
