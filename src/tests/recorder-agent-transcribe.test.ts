import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	planChunks,
	splitCommand,
	fillCommand,
	transcribeSession,
	// @ts-expect-error plain ESM modules without type declarations
} from '../../scripts/recorder-agent/lib/transcribe.mjs';
// @ts-expect-error plain ESM
import { ServerClient } from '../../scripts/recorder-agent/lib/client.mjs';
// @ts-expect-error plain ESM
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
// @ts-expect-error plain ESM
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
// @ts-expect-error plain ESM
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const ffmpegDescribe = hasFfmpeg ? describe : describe.skip;
const FAKE_WHISPER = path.resolve('scripts/recorder-agent/testing/fake-whisper.mjs');

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-transcribe-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('planChunks', () => {
	it('pads speech, merges close intervals and breaks at long silences', () => {
		const chunks = planChunks(
			[
				[1000, 2000],
				[3000, 4000],
				[60_000, 61_000],
			],
			100_000,
			{ maxMs: 600_000 }
		);
		expect(chunks).toEqual([
			{ startMs: 700, endMs: 4300 },
			{ startMs: 59_700, endMs: 61_300 },
		]);
	});

	it('clamps the padding to the session and cuts a very long stretch at the limit', () => {
		expect(planChunks([[0, 1000]], 1100, { maxMs: 600_000 })).toEqual([
			{ startMs: 0, endMs: 1100 },
		]);
		const long = planChunks([[0, 25 * 60_000]], 30 * 60_000, { maxMs: 10 * 60_000 });
		expect(long.map((c: any) => c.endMs - c.startMs)).toEqual([600_000, 600_000, 300_300]);
		expect(long[1].startMs).toBe(long[0].endMs);
	});

	it('property: every chunk is within the limit, ordered, and covers all speech', () => {
		const interval = fc
			.tuple(fc.integer({ min: 0, max: 3_000_000 }), fc.integer({ min: 20, max: 200_000 }))
			.map(([a, len]) => [a, a + len] as [number, number]);
		fc.assert(
			fc.property(
				fc.array(interval, { maxLength: 40 }),
				fc.integer({ min: 30_000, max: 600_000 }),
				(intervals, maxMs) => {
					const duration = 3_300_000;
					const chunks = planChunks(intervals, duration, { maxMs });
					let prevEnd = -1;
					for (const c of chunks) {
						expect(c.endMs - c.startMs).toBeLessThanOrEqual(maxMs);
						expect(c.startMs).toBeGreaterThanOrEqual(prevEnd);
						expect(c.startMs).toBeGreaterThanOrEqual(0);
						expect(c.endMs).toBeLessThanOrEqual(duration);
						prevEnd = c.endMs;
					}
					for (const [a, b] of intervals) {
						// Every moment of speech lies inside some chunk.
						for (const t of [a, (a + b) / 2, b - 1]) {
							expect(chunks.some((c: any) => t >= c.startMs && t <= c.endMs)).toBe(
								true
							);
						}
					}
				}
			),
			{ numRuns: 200 }
		);
	});
});

describe('command templates', () => {
	it('splits on spaces and honours quotes without a shell', () => {
		expect(splitCommand(`python3 "/my dir/x.py" --audio '{audio}' --flag`)).toEqual([
			'python3',
			'/my dir/x.py',
			'--audio',
			'{audio}',
			'--flag',
		]);
		expect(() => splitCommand('a "b')).toThrow(/Unbalanced/);
	});

	it('fills placeholders after splitting so a path with spaces or shell characters stays one argument', () => {
		const args = fillCommand(['run', '--audio={audio}', '{unknown}'], {
			audio: '/a b/$(rm -rf x);.wav',
		});
		expect(args).toEqual(['run', '--audio=/a b/$(rm -rf x);.wav', '{unknown}']);
	});
});

ffmpegDescribe('transcribeSession', () => {
	let server: any;
	beforeEach(async () => {
		server = new FakeRecorderServer();
		await server.listen();
	});
	afterEach(() => server.close());

	function session(name: string) {
		const dir = path.join(tmp, name);
		buildSyntheticSession(dir, {
			durationMs: 40_000,
			speakers: [
				{
					user_id: '111',
					name: 'Alice',
					freq: 300,
					bursts: [
						[1000, 3000],
						[30_000, 32_000],
					],
				},
				{ user_id: '222', name: 'Bob', freq: 500, bursts: [[5000, 7000]] },
			],
		});
		return dir;
	}

	it('provider none writes empty transcript and caption files', async () => {
		const dir = session('none');
		const t = await transcribeSession(dir, { provider: 'none', log: silentLogger() });
		expect(t.words).toEqual([]);
		for (const f of ['transcript.json', 'captions.srt', 'captions.vtt', 'captions.ass']) {
			expect(fs.existsSync(path.join(dir, f))).toBe(true);
		}
	});

	it('local provider runs the command template per chunk and offsets word times onto the timeline', async () => {
		const dir = session('local');
		const t = await transcribeSession(dir, {
			provider: 'local',
			language: 'fr',
			command: `node "${FAKE_WHISPER}" --audio "{audio}" --language {language}`,
			log: silentLogger(),
		});
		const alice = t.words.filter((w: any) => w.speaker === '111');
		// Alice has two chunks (a 27 s silence between): 0.7 s and 29.7 s starts.
		expect(
			alice.filter((w: any) => w.word === 'marker').map((w: any) => +w.start.toFixed(2))
		).toEqual([1.2, 30.2]);
		expect(t.words.some((w: any) => w.word === 'end-fr')).toBe(true);
		const bob = t.words.find((w: any) => w.speaker === '222' && w.word === 'marker');
		expect(bob.start).toBeCloseTo(4.7 + 0.5, 2);
		// Captions merge both speakers on one timeline, in time order, with names and colours.
		expect(t.captions.length).toBeGreaterThanOrEqual(3);
		const starts = t.captions.map((c: any) => c.start);
		expect(starts).toEqual([...starts].sort((a: number, b: number) => a - b));
		expect(t.speakers.map((s: any) => s.color)).toEqual(['#FF6B6B', '#4ECDC4']);
		expect(fs.readFileSync(path.join(dir, 'captions.srt'), 'utf8')).toContain('[Bob] marker');
		expect(fs.readFileSync(path.join(dir, 'captions.ass'), 'utf8')).toContain('Dialogue:');
		// No audio chunks are left behind.
		expect(
			fs
				.readdirSync(path.join(dir, 'work', 'transcribe'))
				.filter((f) => /\.(wav|ogg)$/.test(f))
		).toEqual([]);
	});

	it('reuses an earlier result instead of transcribing again', async () => {
		const dir = session('cache');
		const opts = {
			provider: 'local',
			command: `node "${FAKE_WHISPER}" --audio "{audio}" --language {language}`,
			log: silentLogger(),
		};
		await transcribeSession(dir, opts);
		const broken = { ...opts, command: 'node -e "process.exit(9)"' };
		const again = await transcribeSession(dir, broken);
		expect(again.words.length).toBeGreaterThan(0);
		await expect(transcribeSession(dir, { ...broken, force: true })).rejects.toThrow();
	});

	it('spacebot provider uploads small chunks to the server and offsets the answer', async () => {
		const dir = session('spacebot');
		server.transcriber = () => ({
			words: [{ word: 'hello', start: 0.2, end: 0.6 }],
			text: 'hello',
		});
		const client = new ServerClient({
			baseUrl: server.url,
			token: server.token,
			sleep: async () => {},
		});
		const t = await transcribeSession(dir, {
			provider: 'spacebot',
			language: 'en',
			client,
			log: silentLogger(),
		});
		// Alice: two chunks, Bob: one.
		expect(server.transcribed).toHaveLength(3);
		for (const call of server.transcribed) {
			expect(call.contentType).toBe('audio/ogg');
			expect(call.language).toBe('en');
			expect(call.bytes).toBeGreaterThan(100);
			expect(call.bytes).toBeLessThan(25 * 1024 * 1024);
		}
		const alice = t.words
			.filter((w: any) => w.speaker === '111')
			.map((w: any) => +w.start.toFixed(2));
		expect(alice).toEqual([0.9, 29.9]);
	});

	it('spacebot provider needs a server client', async () => {
		const dir = session('noclient');
		await expect(
			transcribeSession(dir, { provider: 'spacebot', log: silentLogger() })
		).rejects.toThrow(/server connection/);
	});

	it('explains how to install faster-whisper when the local engine is missing', async () => {
		const dir = session('missing');
		const script = path.join(tmp, 'exit3.mjs');
		fs.writeFileSync(
			script,
			"console.error('faster-whisper is not installed. Run: pip install faster-whisper'); process.exit(3);"
		);
		const err: any = await transcribeSession(dir, {
			provider: 'local',
			command: `node "${script}"`,
			log: silentLogger(),
		}).catch((e) => e);
		expect(err.message).toMatch(/faster-whisper/);
		expect(err.hint).toMatch(/pip install faster-whisper/);
		expect(err.exitCode).toBe(3);
	});
});
