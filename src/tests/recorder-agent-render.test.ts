import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	buildEnableExpressions,
	buildSegmentGraph,
	cacheAvatar,
	encoderArgs,
	planSegments,
	renderSession,
	OUTPUT_SPECS,
	// @ts-expect-error plain ESM modules without type declarations
} from '../../scripts/recorder-agent/lib/render.mjs';
// @ts-expect-error plain ESM
import { computeLayout, gridFor } from '../../scripts/recorder-agent/lib/layout.mjs';
// @ts-expect-error plain ESM
import { Canvas } from '../../scripts/recorder-agent/lib/png.mjs';
// @ts-expect-error plain ESM
import { groupCaptions } from '../../scripts/recorder-agent/lib/captions.mjs';
// @ts-expect-error plain ESM
import { loadTemplate } from '../../scripts/recorder-agent/lib/template.mjs';
// @ts-expect-error plain ESM
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
// @ts-expect-error plain ESM
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
// @ts-expect-error plain ESM
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const hasLibx264 =
	hasFfmpeg &&
	/libx264/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout.toString());
const hasFont = [
	'/usr/share/fonts/liberation/LiberationSans-Bold.ttf',
	'/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
	'/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
	'/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
	'/usr/share/fonts/noto/NotoSans-Bold.ttf',
].some((f) => fs.existsSync(f));
const canRender = hasLibx264 && hasFont;

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-render-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('enable expressions and segments', () => {
	it('clips intervals to a segment and makes times local to it', () => {
		const exprs = buildEnableExpressions(
			[
				[1000, 4000],
				[7500, 9500],
				[20_000, 21_000],
			],
			8000,
			16_000
		);
		expect(exprs).toEqual(['between(t,0,1.5)']);
	});

	it('splits a long list into several short expressions that together cover every interval', () => {
		const intervals = Array.from(
			{ length: 250 },
			(_, i) => [i * 1000, i * 1000 + 400] as [number, number]
		);
		const exprs = buildEnableExpressions(intervals, 0, 250_000, 60);
		expect(exprs).toHaveLength(5);
		for (const e of exprs) {
			expect(e.split('+').length).toBeLessThanOrEqual(60);
			expect(e.length).toBeLessThan(2000);
		}
		expect(exprs.join('+').split('+')).toHaveLength(250);
	});

	it('returns nothing when the speaker is silent in the segment', () => {
		expect(buildEnableExpressions([[1000, 2000]], 5000, 9000)).toEqual([]);
	});

	it('plans whole-second segments that tile the session', () => {
		expect(planSegments(20_000, 8)).toEqual([
			{ index: 0, startMs: 0, endMs: 8000 },
			{ index: 1, startMs: 8000, endMs: 16_000 },
			{ index: 2, startMs: 16_000, endMs: 20_000 },
		]);
		const three = planSegments(3 * 3600 * 1000, 300);
		expect(three).toHaveLength(36);
		expect(three.at(-1)?.endMs).toBe(3 * 3600 * 1000);
	});
});

describe('layout', () => {
	it('uses the grid sizes from the brief', () => {
		expect([1, 2, 3, 4, 5, 6, 7, 9].map((n) => gridFor(n, false))).toEqual([
			{ cols: 1, rows: 1 },
			{ cols: 2, rows: 1 },
			{ cols: 2, rows: 2 },
			{ cols: 2, rows: 2 },
			{ cols: 3, rows: 2 },
			{ cols: 3, rows: 2 },
			{ cols: 3, rows: 3 },
			{ cols: 3, rows: 3 },
		]);
		expect(gridFor(2, true)).toEqual({ cols: 1, rows: 2 });
	});

	it('keeps every tile inside the picture, above the captions, and apart from the others', () => {
		for (const [w, h] of [
			[1920, 1080],
			[1080, 1920],
		]) {
			for (let n = 1; n <= 9; n++) {
				const l = computeLayout(w, h, n);
				expect(l.tiles).toHaveLength(n);
				for (const [i, t] of l.tiles.entries()) {
					expect(t.x).toBeGreaterThanOrEqual(0);
					expect(t.y).toBeGreaterThanOrEqual(0);
					expect(t.x + t.w).toBeLessThanOrEqual(w);
					expect(t.y + t.h).toBeLessThanOrEqual(h - l.captionBand);
					expect(t.wave.y + t.wave.h).toBeLessThan(t.y + t.h);
					expect(t.avatar.cy + t.avatar.d / 2).toBeLessThan(t.y + t.h);
					for (const o of l.tiles.slice(i + 1)) {
						const apart =
							t.x + t.w <= o.x ||
							o.x + o.w <= t.x ||
							t.y + t.h <= o.y ||
							o.y + o.h <= t.y;
						expect(apart).toBe(true);
					}
				}
			}
		}
	});

	it('centres a single speaker in one large tile', () => {
		const l = computeLayout(1920, 1080, 1);
		expect(Math.abs(l.tiles[0].x + l.tiles[0].w / 2 - 960)).toBeLessThanOrEqual(2);
		expect(l.tiles[0].w).toBeGreaterThan(1200);
	});
});

describe('segment filter graph', () => {
	const layout = computeLayout(1920, 1080, 2);
	const speakers = [
		{
			user_id: '1',
			name: 'A',
			color: '#FF6B6B',
			intervals: [
				[1000, 2000],
				[3000, 4000],
				[5000, 6000],
			],
			track: '/x/1.ogg',
		},
		{ user_id: '2', name: 'B', color: '#4ECDC4', intervals: [], track: '/x/2.ogg' },
	];
	const graph = buildSegmentGraph({
		layout,
		speakers,
		startMs: 0,
		endMs: 8000,
		fps: 25,
		frames: 200,
		waveScale: 'sqrt',
		waveBoost: 2.5,
		assFile: 'seg.ass',
		enableChunk: 2,
	});

	it('has a waveform per speaker, ring overlays only where someone speaks, in chunks of the given size', () => {
		expect(graph.match(/showwaves/g)).toHaveLength(2);
		expect(graph.match(/enable='/g)).toHaveLength(2); // 3 intervals, 2 terms per expression
		expect(graph).toContain("enable='between(t,1,2)+between(t,3,4)'");
		expect(graph).toContain("enable='between(t,5,6)'");
		expect(graph).toContain('ass=seg.ass');
		expect(graph).toMatch(/\[v\]\s*$/);
	});

	it('repeats the single background frame instead of decoding it per frame', () => {
		expect(graph.split('\n')[0]).toContain('loop=loop=200:size=1:start=0');
	});

	it('omits the caption filter when there are no captions', () => {
		const g = buildSegmentGraph({
			layout,
			speakers,
			startMs: 0,
			endMs: 8000,
			fps: 25,
			frames: 200,
			waveScale: 'sqrt',
			waveBoost: 2.5,
		});
		expect(g).not.toContain('ass=');
	});

	it('uses the same encoder settings for every segment', () => {
		expect(encoderArgs('libx264', 25)).toContain('libx264');
		expect(encoderArgs('h264_nvenc', 25)).toContain('h264_nvenc');
		expect(encoderArgs('libx264', 25)).toEqual(encoderArgs('libx264', 25));
	});
});

describe('png canvas', () => {
	it.skipIf(!hasFfmpeg)('writes a PNG that ffmpeg decodes with the drawn colours', () => {
		const c = new Canvas(40, 30);
		c.fill('#102030');
		c.disc(20, 15, 8, '#FF0000');
		const file = path.join(tmp, 'c.png');
		fs.writeFileSync(file, c.toPng());
		const raw = execFileSync('ffmpeg', [
			'-v',
			'error',
			'-i',
			file,
			'-f',
			'rawvideo',
			'-pix_fmt',
			'rgba',
			'-',
		]);
		expect(raw.length).toBe(40 * 30 * 4);
		const px = (x: number, y: number) => [
			...raw.subarray((y * 40 + x) * 4, (y * 40 + x) * 4 + 4),
		];
		expect(px(0, 0)).toEqual([16, 32, 48, 255]);
		expect(px(20, 15)).toEqual([255, 0, 0, 255]);
	});
});

describe('avatar cache', () => {
	it('downloads once, reuses the file, and falls back to null on failure', async () => {
		const server = new FakeRecorderServer();
		const c = new Canvas(8, 8);
		c.fill('#0000FF');
		server.files.set('/a/u1.png', c.toPng());
		await server.listen();
		try {
			const dir = path.join(tmp, 'avatars');
			const file = await cacheAvatar(`${server.url}/a/u1.png`, dir, 'u1', {
				log: silentLogger(),
			});
			expect(file && fs.existsSync(file)).toBe(true);
			const before = fs.statSync(file as string).mtimeMs;
			await server.close();
			// The server is gone: the cached file is used, no request is made.
			expect(
				await cacheAvatar(`${server.url}/a/u1.png`, dir, 'u1', { log: silentLogger() })
			).toBe(file);
			expect(fs.statSync(file as string).mtimeMs).toBe(before);
			expect(
				await cacheAvatar(`${server.url}/a/missing.png`, dir, 'u2', { log: silentLogger() })
			).toBeNull();
			expect(await cacheAvatar('file:///etc/passwd', dir, 'u3')).toBeNull();
			expect(await cacheAvatar(null, dir, 'u4')).toBeNull();
			expect(await cacheAvatar('https://x/y.png', dir, '../evil')).toBeNull();
		} finally {
			await server.close().catch(() => {});
		}
	});
});

// A real render: three speakers, 20 s, fake intervals and a fake transcript, then frames
// pulled out of the finished files and checked pixel by pixel.
describe.skipIf(!canRender)('render (real ffmpeg)', () => {
	const TITLE = 3; // seconds of title card before the content
	let dir: string;
	let elapsedMs = 0;
	let files: Array<{ name: string; bytes: number; kind: string }>;
	let tpl: any;
	const server = new FakeRecorderServer();
	const logs: string[] = [];

	beforeAll(async () => {
		tpl = loadTemplate('default');
		const avatar = new Canvas(64, 64);
		avatar.fill('#1E3CDC'); // a solid blue avatar for Carol
		server.files.set('/avatars/carol.png', avatar.toPng());
		await server.listen();
		dir = path.join(tmp, 'render-session');
		buildSyntheticSession(dir, {
			durationMs: 20_000,
			title: 'Weekly sync',
			speakers: [
				{
					user_id: '111',
					name: 'Alice',
					freq: 300,
					bursts: [
						[1000, 4000],
						[10_000, 13_000],
					],
				},
				{
					user_id: '222',
					name: 'Bob',
					freq: 500,
					bursts: [
						[5000, 8000],
						[15_000, 18_000],
					],
				},
				{
					user_id: '333',
					name: 'Carol Ann',
					freq: 700,
					bursts: [[8500, 9500]],
					avatar_url: `${server.url}/avatars/carol.png`,
				},
			],
		});
		const words = [
			['111', 'Hello', 1.2],
			['111', 'everyone', 1.7],
			['111', 'welcome', 2.2],
			['222', 'Thanks', 5.2],
			['222', 'for', 5.6],
			['222', 'having', 6.0],
		].map(([speaker, word, start]) => ({
			speaker,
			word,
			start: start as number,
			end: (start as number) + 0.35,
		}));
		fs.writeFileSync(
			path.join(dir, 'transcript.json'),
			JSON.stringify({ captions: groupCaptions(words) })
		);
		const t0 = Date.now();
		files = await renderSession(dir, {
			encoder: 'libx264',
			segmentSeconds: 8, // three segments, so the joins and the clipped intervals are exercised
			enableChunk: 1, // one overlay per interval, so chunked expressions are exercised too
			keepWork: true,
			log: {
				info: (m: string) => logs.push(m),
				warn: (m: string) => logs.push(m),
				debug: () => {},
				error: () => {},
			} as any,
		});
		elapsedMs = Date.now() - t0;
	}, 180_000);
	afterAll(() => server.close());

	function probe(file: string) {
		const out = execFileSync('ffprobe', [
			'-v',
			'error',
			'-show_entries',
			'stream=codec_type,codec_name,width,height,pix_fmt:format=duration',
			'-of',
			'json',
			file,
		]).toString();
		return JSON.parse(out);
	}

	/** Mean RGB of a rectangle of the frame at video time `t`. */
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
	const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
	const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
	/** How many pixels of the region are close to a colour. */
	function near(
		file: string,
		t: number,
		r: { x: number; y: number; w: number; h: number },
		color: number[],
		tol = 60
	) {
		const { raw } = region(file, t, r);
		let count = 0;
		for (let i = 0; i < raw.length; i += 3)
			if (dist([raw[i], raw[i + 1], raw[i + 2]], color) < tol) count++;
		return count;
	}
	/** A 4x4 patch inside the tile's outline, on its left edge, halfway down. */
	const edge = (tile: any) => ({ x: tile.x + 2, y: tile.y + Math.round(tile.h / 2), w: 4, h: 4 });

	it('writes the three outputs with the right kinds', () => {
		expect(files.map((f) => f.name).sort()).toEqual([
			'audio-mix.mp3',
			'video-16x9.mp4',
			'video-9x16.mp4',
		]);
		expect(Object.fromEntries(files.map((f) => [f.name, f.kind]))).toEqual({
			'audio-mix.mp3': 'audio',
			'video-16x9.mp4': 'video16x9',
			'video-9x16.mp4': 'video9x16',
		});
		for (const f of files) expect(f.bytes).toBeGreaterThan(1000);
		expect(Object.keys(OUTPUT_SPECS)).toEqual(['video16x9', 'video9x16', 'audio']);
	});

	it('produces H.264 at the right size with the title card, content and outro in the duration', () => {
		const wide = probe(path.join(dir, 'video-16x9.mp4'));
		const tall = probe(path.join(dir, 'video-9x16.mp4'));
		const v = (p: any) => p.streams.find((s: any) => s.codec_type === 'video');
		const a = (p: any) => p.streams.find((s: any) => s.codec_type === 'audio');
		expect([v(wide).width, v(wide).height, v(wide).codec_name]).toEqual([1920, 1080, 'h264']);
		expect([v(tall).width, v(tall).height, v(tall).codec_name]).toEqual([1080, 1920, 'h264']);
		expect(a(wide).codec_name).toBe('aac');
		const expected = TITLE + 20 + tpl.outro.seconds;
		expect(Math.abs(Number(wide.format.duration) - expected)).toBeLessThan(0.3);
		expect(Math.abs(Number(tall.format.duration) - expected)).toBeLessThan(0.3);
		const mix = probe(path.join(dir, 'audio-mix.mp3'));
		expect(Math.abs(Number(mix.format.duration) - 20)).toBeLessThan(0.3);
	});

	it('shows the speaking ring only while that speaker is active (16:9, across segment joins)', () => {
		const file = path.join(dir, 'video-16x9.mp4');
		const layout = computeLayout(1920, 1080, 3);
		const [alice, bob, carol] = layout.tiles;
		const [cA, cB, cC] = [hex(tpl.palette[0]), hex(tpl.palette[1]), hex(tpl.palette[2])];
		const at = (content: number) => TITLE + content;
		// Alice speaks 1-4 s and 10-13 s (the second burst is in segment 2).
		expect(dist(region(file, at(2.0), edge(alice)).mean, cA)).toBeLessThan(40);
		expect(dist(region(file, at(6.0), edge(alice)).mean, cA)).toBeGreaterThan(120);
		expect(dist(region(file, at(11.5), edge(alice)).mean, cA)).toBeLessThan(40);
		expect(dist(region(file, at(14.0), edge(alice)).mean, cA)).toBeGreaterThan(120);
		// Bob speaks 5-8 s and 15-18 s (the second in segment 3); at 2 s he is quiet.
		expect(dist(region(file, at(6.0), edge(bob)).mean, cB)).toBeLessThan(40);
		expect(dist(region(file, at(2.0), edge(bob)).mean, cB)).toBeGreaterThan(120);
		expect(dist(region(file, at(16.5), edge(bob)).mean, cB)).toBeLessThan(40);
		// Carol speaks 8.5-9.5 s, in segment 2 only.
		expect(dist(region(file, at(9.0), edge(carol)).mean, cC)).toBeLessThan(40);
		expect(dist(region(file, at(7.0), edge(carol)).mean, cC)).toBeGreaterThan(120);
		expect(dist(region(file, at(10.5), edge(carol)).mean, cC)).toBeGreaterThan(120);
		// The ring tracks one speaker at a time here: when Bob talks, Alice's edge stays at rest.
		expect(dist(region(file, at(6.0), edge(alice)).mean, cA)).toBeGreaterThan(120);
	});

	it('does the same in the 9:16 layout', () => {
		const file = path.join(dir, 'video-9x16.mp4');
		const layout = computeLayout(1080, 1920, 3);
		const [alice, bob] = layout.tiles;
		expect(dist(region(file, TITLE + 2.0, edge(alice)).mean, hex(tpl.palette[0]))).toBeLessThan(
			40
		);
		expect(
			dist(region(file, TITLE + 6.0, edge(alice)).mean, hex(tpl.palette[0]))
		).toBeGreaterThan(120);
		expect(dist(region(file, TITLE + 6.0, edge(bob)).mean, hex(tpl.palette[1]))).toBeLessThan(
			40
		);
	});

	it('draws a live waveform in the speaker colour only while they speak', () => {
		const file = path.join(dir, 'video-16x9.mp4');
		const [alice] = computeLayout(1920, 1080, 3).tiles;
		const color = hex(tpl.palette[0]);
		const active = near(file, TITLE + 2.0, alice.wave, color);
		const quiet = near(file, TITLE + 6.0, alice.wave, color);
		expect(active).toBeGreaterThan(200);
		expect(quiet).toBeLessThan(20);
	});

	it('burns the caption in at the bottom, in the speaker colour, only while it is active', () => {
		const file = path.join(dir, 'video-16x9.mp4');
		const band = { x: 400, y: 900, w: 1120, h: 150 };
		const color = hex(tpl.palette[0]);
		// "Hello everyone welcome" runs from 1.2 s to about 2.55 s.
		expect(near(file, TITLE + 2.0, band, color)).toBeGreaterThan(300);
		expect(near(file, TITLE + 4.0, band, color)).toBe(0);
		// Bob's caption (5.2 s on) is in his colour.
		expect(near(file, TITLE + 6.0, band, hex(tpl.palette[1]))).toBeGreaterThan(300);
		const bg = hex(tpl.background);
		const quiet = region(file, TITLE + 4.0, band);
		expect(dist(quiet.mean, bg)).toBeLessThan(8);
	});

	it('draws the title card first (no tiles yet) and the avatar image where one was given', () => {
		const file = path.join(dir, 'video-16x9.mp4');
		const layout = computeLayout(1920, 1080, 3);
		const bg = hex(tpl.background);
		const titleText = region(file, 1.5, { x: 600, y: 400, w: 720, h: 120 });
		expect(dist(titleText.mean, bg)).toBeGreaterThan(10); // text is on screen
		const [, , carol] = layout.tiles;
		expect(
			dist(region(file, 1.5, { x: carol.x + 20, y: carol.y + 20, w: 8, h: 8 }).mean, bg)
		).toBeLessThan(6); // no tile during the title
		// Carol's avatar is her solid blue picture, not a circle in her palette colour.
		const centre = { x: carol.avatar.cx - 3, y: carol.avatar.cy - 3, w: 6, h: 6 };
		expect(dist(region(file, TITLE + 1.0, centre).mean, [30, 60, 220])).toBeLessThan(25);
		// Alice has no avatar: a circle in her colour (the letter sits on it, so sample off-centre).
		const [alice] = layout.tiles;
		const offCentre = {
			x: alice.avatar.cx - Math.round(alice.avatar.d * 0.4),
			y: alice.avatar.cy - 3,
			w: 6,
			h: 6,
		};
		expect(dist(region(file, TITLE + 1.0, offCentre).mean, hex(tpl.palette[0]))).toBeLessThan(
			30
		);
	});

	it('renders a three-segment 20 s session quickly enough to be practical', () => {
		console.log(
			`recorder-agent render: 20 s session, 16:9 + 9:16 + mp3, libx264: ${(elapsedMs / 1000).toFixed(1)} s`
		);
		expect(elapsedMs).toBeLessThan(150_000);
	});

	it('resumes: a second run reuses finished segments', async () => {
		const again: string[] = [];
		await renderSession(dir, {
			encoder: 'libx264',
			segmentSeconds: 8,
			enableChunk: 1,
			keepWork: true,
			outputs: ['video16x9'],
			log: {
				info: (m: string) => again.push(m),
				warn: () => {},
				debug: () => {},
				error: () => {},
			} as any,
		});
		expect(again.filter((m) => /already rendered/.test(m))).toHaveLength(3);
	}, 120_000);

	it('rejects an unknown output and a session without speakers', async () => {
		await expect(renderSession(dir, { outputs: ['gif' as any] })).rejects.toThrow(
			/Unknown output/
		);
		const empty = path.join(tmp, 'empty-session');
		buildSyntheticSession(empty, { durationMs: 1000, speakers: [] });
		await expect(renderSession(empty, {})).rejects.toThrow(/no recorded speakers/);
	});
});

describe('templates', () => {
	it('merges a user template over the default and keeps what it does not set', () => {
		const userDir = path.join(tmp, 'tpl-user');
		fs.mkdirSync(userDir, { recursive: true });
		fs.writeFileSync(
			path.join(userDir, 'sunset.yaml'),
			"background: '#201010'\npalette: ['#FFAA00', '#00AAFF']\ntitle:\n  seconds: 5\n"
		);
		const t = loadTemplate('sunset', { userDir });
		expect(t.background).toBe('#201010');
		expect(t.palette).toEqual(['#FFAA00', '#00AAFF']);
		expect(t.title.seconds).toBe(5);
		expect(t.title.text).toBe('{title}'); // from default
		expect(t.fps).toBe(25);
	});

	it('rejects bad colours, an unknown name and a path-like name', () => {
		const userDir = path.join(tmp, 'tpl-bad');
		fs.mkdirSync(userDir, { recursive: true });
		fs.writeFileSync(path.join(userDir, 'bad.yaml'), 'background: red\n');
		expect(() => loadTemplate('bad', { userDir })).toThrow(/#RRGGBB/);
		expect(() => loadTemplate('nope', { userDir })).toThrow(/not found/);
		expect(() => loadTemplate('../default', { userDir })).toThrow(/not a valid template name/);
		expect(loadTemplate('default', { userDir }).name).toBe('default');
	});
});
