/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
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
	buildVocabulary,
	transcribeSource,
} from '../../scripts/recorder-agent/lib/transcribe.mjs';
import { ServerClient } from '../../scripts/recorder-agent/lib/client.mjs';
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const ffmpegDescribe = hasFfmpeg ? describe : describe.skip;
const FAKE_WHISPER = path.resolve('scripts/recorder-agent/testing/fake-whisper.mjs');
const WHISPER_PY = path.resolve('scripts/recorder-agent/whisper_local.py');
const PYTHON =
	process.env.SPACEBOT_RECORDER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const hasPython = spawnSync(PYTHON, ['--version']).status === 0;
const hasFasterWhisper =
	hasPython && spawnSync(PYTHON, ['-c', 'import faster_whisper']).status === 0;

/**
 * A stand-in for the bundled script in --serve mode. It records every start (with its arguments)
 * and every request in FAKE_LOG, and answers each chunk with a word at 0.5 s and one at the end,
 * or, with FAKE_GRID=1, one word every half second so overlaps between pieces show up.
 */
const FAKE_SERVE = `
import fs from 'node:fs';
import readline from 'node:readline';
const log = process.env.FAKE_LOG;
const note = (o) => log && fs.appendFileSync(log, JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
if (process.env.FAKE_MODE === 'missing') { console.error('faster-whisper is not installed. Run: pip install faster-whisper'); process.exit(3); }
note({ event: 'load', args });
console.log(JSON.stringify({ ready: true, model: 'fake', device: 'cpu', compute_type: 'int8' }));
const language = args[args.indexOf('--language') + 1];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
	const req = JSON.parse(line);
	note({ event: 'request', audio: req.audio });
	if (process.env.FAKE_MODE === 'fail' && /-1\\.wav$/.test(req.audio)) {
		console.log(JSON.stringify({ id: req.id, error: 'boom' }));
		return;
	}
	const seconds = (fs.statSync(req.audio).size - 44) / 32000;
	let words;
	if (process.env.FAKE_GRID) {
		words = [];
		for (let t = 0.25; t < seconds - 0.1; t += 0.5) words.push({ word: 'w', start: t - 0.1, end: t + 0.1 });
	} else {
		words = [
			{ word: 'marker', start: 0.5, end: 0.9 },
			{ word: 'end-' + language, start: Math.max(1, seconds - 0.4), end: Math.max(1.2, seconds - 0.1) },
		];
	}
	console.log(JSON.stringify({ id: req.id, words, text: 'x' }));
});
`;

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
		expect(chunks.map((c: any) => [c.startMs, c.endMs])).toEqual([
			[700, 4300],
			[59_700, 61_300],
		]);
		// A normal piece owns everything it covers.
		for (const c of chunks) {
			expect([c.ownStartMs, c.ownEndMs]).toEqual([c.startMs, c.endMs]);
		}
	});

	it('clamps the padding to the session and cuts a very long stretch at the limit', () => {
		expect(planChunks([[0, 1000]], 1100, { maxMs: 600_000 })).toEqual([
			{ startMs: 0, endMs: 1100, ownStartMs: 0, ownEndMs: 1100 },
		]);
		const long = planChunks([[0, 25 * 60_000]], 30 * 60_000, { maxMs: 10 * 60_000 });
		expect(long.map((c: any) => c.endMs - c.startMs)).toEqual([600_000, 600_000, 300_300]);
		expect(long[1].startMs).toBe(long[0].endMs);
	});

	it('starts a new piece at a silence rather than inside a word when the limit is reached', () => {
		// Speech every 10 s for 5 minutes, limit 2 minutes: every cut falls between two bursts.
		const intervals: Array<[number, number]> = [];
		for (let t = 0; t < 300_000; t += 10_000) intervals.push([t, t + 4000]);
		const chunks = planChunks(intervals, 310_000, { maxMs: 120_000, overlapMs: 4000 });
		expect(chunks.length).toBeGreaterThanOrEqual(3);
		for (const c of chunks) {
			expect([c.ownStartMs, c.ownEndMs]).toEqual([c.startMs, c.endMs]);
			expect(intervals.some(([a, b]) => c.startMs > a + 300 && c.startMs < b)).toBe(false);
		}
	});

	it('overlaps pieces cut out of one unbroken stretch and splits ownership exactly', () => {
		const chunks = planChunks([[0, 100_000]], 100_000, { maxMs: 40_000, overlapMs: 4000 });
		expect(chunks.length).toBeGreaterThan(2);
		// The owned parts tile the stretch; each piece reaches `overlap` into its neighbours.
		expect(chunks[0].ownStartMs).toBe(0);
		expect(chunks.at(-1).ownEndMs).toBe(100_000);
		for (let i = 1; i < chunks.length; i++) {
			expect(chunks[i].ownStartMs).toBe(chunks[i - 1].ownEndMs);
			expect(chunks[i].startMs).toBe(chunks[i].ownStartMs - 4000);
			expect(chunks[i - 1].endMs).toBe(chunks[i - 1].ownEndMs + 4000);
		}
	});

	it('property: pieces stay within the limit, own the timeline once, and cover all speech', () => {
		const interval = fc
			.tuple(fc.integer({ min: 0, max: 3_000_000 }), fc.integer({ min: 20, max: 400_000 }))
			.map(([a, len]) => [a, a + len] as [number, number]);
		fc.assert(
			fc.property(
				fc.array(interval, { maxLength: 40 }),
				fc.integer({ min: 30_000, max: 600_000 }),
				fc.constantFrom(0, 2000, 4000),
				(intervals, maxMs, overlapMs) => {
					const duration = 3_500_000;
					const chunks = planChunks(intervals, duration, { maxMs, overlapMs });
					let prevOwnEnd = -1;
					for (const c of chunks) {
						expect(c.endMs - c.startMs).toBeLessThanOrEqual(maxMs);
						expect(c.startMs).toBeGreaterThanOrEqual(0);
						expect(c.endMs).toBeLessThanOrEqual(duration);
						// Owned parts are ordered and never overlap, and lie inside the piece.
						expect(c.ownStartMs).toBeGreaterThanOrEqual(prevOwnEnd);
						expect(c.ownStartMs).toBeGreaterThanOrEqual(c.startMs);
						expect(c.ownEndMs).toBeLessThanOrEqual(c.endMs);
						expect(c.ownEndMs).toBeGreaterThan(c.ownStartMs);
						prevOwnEnd = c.ownEndMs;
					}
					for (const [a, b] of intervals) {
						// Every moment of speech is owned by exactly one piece, and lies inside it.
						for (const t of [a, (a + b) / 2, b - 1]) {
							const owners = chunks.filter(
								(c: any) => t >= c.ownStartMs && t < c.ownEndMs
							);
							expect(owners.length).toBe(1);
							expect(t >= owners[0].startMs && t <= owners[0].endMs).toBe(true);
						}
					}
				}
			),
			{ numRuns: 300 }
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

	describe('the bundled engine runs once for all chunks', () => {
		let serveScript: string;
		const savedPython = process.env.SPACEBOT_RECORDER_PYTHON;
		beforeAll(() => {
			serveScript = path.join(tmp, 'fake-serve.mjs');
			fs.writeFileSync(serveScript, FAKE_SERVE);
		});
		beforeEach(() => {
			process.env.SPACEBOT_RECORDER_PYTHON = process.execPath;
		});
		afterEach(() => {
			if (savedPython === undefined) delete process.env.SPACEBOT_RECORDER_PYTHON;
			else process.env.SPACEBOT_RECORDER_PYTHON = savedPython;
			delete process.env.FAKE_LOG;
			delete process.env.FAKE_MODE;
			delete process.env.FAKE_GRID;
		});
		const events = (file: string) =>
			fs
				.readFileSync(file, 'utf8')
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l));

		it('loads the model once for every speaker and offsets each chunk onto the timeline', async () => {
			const dir = session('serve');
			const log = path.join(tmp, 'serve.log');
			process.env.FAKE_LOG = log;
			const t = await transcribeSession(dir, {
				provider: 'local',
				language: 'fr',
				model: 'auto',
				script: serveScript,
				log: silentLogger(),
			});
			const ev = events(log);
			// One start, then Alice's two chunks and Bob's one.
			expect(ev.filter((e: any) => e.event === 'load')).toHaveLength(1);
			expect(ev.filter((e: any) => e.event === 'request')).toHaveLength(3);
			const alice = t.words.filter((w: any) => w.speaker === '111');
			expect(
				alice.filter((w: any) => w.word === 'marker').map((w: any) => +w.start.toFixed(2))
			).toEqual([1.2, 30.2]);
			const bob = t.words.find((w: any) => w.speaker === '222' && w.word === 'marker');
			expect(bob.start).toBeCloseTo(4.7 + 0.5, 2);
			expect(t.words.some((w: any) => w.word === 'end-fr')).toBe(true);
			const args = ev[0].args;
			expect(args).toContain('--serve');
			expect(args[args.indexOf('--model') + 1]).toBe('auto');
			expect(args[args.indexOf('--language') + 1]).toBe('fr');
			// No audio chunks are left behind.
			expect(
				fs
					.readdirSync(path.join(dir, 'work', 'transcribe'))
					.filter((f) => /\.(wav|ogg)$/.test(f))
			).toEqual([]);
		});

		it('hands the speaker names, the title and the owner list to the script as vocabulary', async () => {
			const dir = session('vocab');
			const log = path.join(tmp, 'vocab.log');
			process.env.FAKE_LOG = log;
			await transcribeSession(dir, {
				provider: 'local',
				script: serveScript,
				vocabulary: 'NebulaKit, Zephyra Okonkwo\nalice',
				log: silentLogger(),
			});
			const args = events(log)[0].args;
			const terms = args.flatMap((a: string, i: number) =>
				a === '--vocabulary' ? [args[i + 1]] : []
			);
			expect(terms).toEqual([
				'NebulaKit',
				'Zephyra Okonkwo',
				'alice', // the owner's spelling wins; the speaker "Alice" is the same term
				'Bob',
				'Synthetic session',
			]);
		});

		it('turns the prompt off with vocabulary: false', async () => {
			const dir = session('novocab');
			const log = path.join(tmp, 'novocab.log');
			process.env.FAKE_LOG = log;
			await transcribeSession(dir, {
				provider: 'local',
				script: serveScript,
				vocabulary: false,
				log: silentLogger(),
			});
			expect(events(log)[0].args).not.toContain('--vocabulary');
		});

		it('keeps one word, once, where two pieces of one unbroken stretch overlap', async () => {
			const dir = path.join(tmp, 'overlap');
			buildSyntheticSession(dir, {
				durationMs: 40_000,
				speakers: [{ user_id: '111', name: 'Alice', freq: 300, bursts: [[1000, 39_000]] }],
			});
			process.env.FAKE_GRID = '1';
			const t = await transcribeSession(dir, {
				provider: 'local',
				script: serveScript,
				maxChunkMs: 12_000,
				log: silentLogger(),
			});
			// The engine hears a word every 0.5 s in every piece, overlaps included. The result must
			// be one train of words with no doubled word at any cut and no hole at any cut.
			const starts = t.words.map((w: any) => w.start).sort((a: number, b: number) => a - b);
			expect(starts.length).toBeGreaterThan(60);
			for (let i = 1; i < starts.length; i++) {
				const gap = starts[i] - starts[i - 1];
				expect(gap).toBeGreaterThan(0.05); // never twice
				expect(gap).toBeLessThan(1.01); // never a missing word at a cut
			}
		});

		it('reports a failed chunk instead of dropping it', async () => {
			const dir = session('serve-fail');
			process.env.FAKE_MODE = 'fail';
			await expect(
				transcribeSession(dir, {
					provider: 'local',
					script: serveScript,
					log: silentLogger(),
				})
			).rejects.toThrow(/boom/);
		});

		it('explains how to install faster-whisper when the script exits with code 3', async () => {
			const dir = session('serve-missing');
			process.env.FAKE_MODE = 'missing';
			const err: any = await transcribeSession(dir, {
				provider: 'local',
				script: serveScript,
				log: silentLogger(),
			}).catch((e) => e);
			expect(err.hint).toMatch(/pip install faster-whisper/);
			expect(err.exitCode).toBe(3);
		});

		it('transcribes again when the vocabulary or the audio source changes, and reuses the result otherwise', async () => {
			const dir = session('serve-cache');
			const log = path.join(tmp, 'cache.log');
			process.env.FAKE_LOG = log;
			const opts = { provider: 'local', script: serveScript, log: silentLogger() };
			await transcribeSession(dir, opts);
			await transcribeSession(dir, opts);
			expect(events(log).filter((e: any) => e.event === 'load')).toHaveLength(1);
			await transcribeSession(dir, { ...opts, vocabulary: 'Zephyra' });
			await transcribeSession(dir, { ...opts, vocabulary: 'Zephyra', source: 'enhanced' });
			expect(events(log).filter((e: any) => e.event === 'load')).toHaveLength(3);
		});
	});

	it('a custom command still runs once per chunk', async () => {
		const dir = session('custom-count');
		const counter = path.join(tmp, 'custom-count.txt');
		const script = path.join(tmp, 'custom-count.mjs');
		fs.writeFileSync(
			script,
			`import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(counter)}, 'x'); console.log(JSON.stringify({ words: [{ word: 'hi', start: 0.1, end: 0.3 }], text: 'hi' }));`
		);
		const t = await transcribeSession(dir, {
			provider: 'local',
			command: `node "${script}" --audio "{audio}"`,
			log: silentLogger(),
		});
		expect(fs.readFileSync(counter, 'utf8')).toHaveLength(3); // Alice twice, Bob once
		expect(t.words.filter((w: any) => w.word === 'hi')).toHaveLength(3);
	});
});

describe('vocabulary and source', () => {
	it('builds the term list from the owner, the speakers and the title without duplicates', () => {
		const manifest = {
			title: 'Starfall Release Room',
			speakers: [
				{ name: 'Davis' },
				{ name: 'User 1234' },
				{ name: 'davis' },
				{ name: 'Skipped', skipped: true },
			],
		};
		expect(buildVocabulary(['NebulaKit', ' '], manifest)).toEqual([
			'NebulaKit',
			'Davis',
			'Starfall Release Room',
		]);
		expect(buildVocabulary('A, B\nC', { speakers: [] })).toEqual(['A', 'B', 'C']);
		expect(buildVocabulary(false, manifest)).toEqual([]);
	});

	it('property: the list is capped, has no blanks and no case-insensitive duplicates', () => {
		fc.assert(
			fc.property(fc.array(fc.string(), { maxLength: 80 }), (terms) => {
				const out = buildVocabulary(terms, { speakers: [], title: 'T' });
				expect(out.length).toBeLessThanOrEqual(40);
				expect(out.every((t: string) => t.trim() === t && t.length > 0)).toBe(true);
				expect(new Set(out.map((t: string) => t.toLowerCase())).size).toBe(out.length);
			}),
			{ numRuns: 200 }
		);
	});

	it('picks the raw or the cleaned track, and refuses an unknown source', () => {
		const dir = path.join(tmp, 'source');
		fs.mkdirSync(path.join(dir, 'tracks', 'enhanced'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'tracks', 'a.ogg'), '');
		fs.writeFileSync(path.join(dir, 'tracks', 'enhanced', 'a.flac'), '');
		const sp = { track: 'tracks/a.ogg', track_enhanced: 'tracks/enhanced/a.flac' };
		expect(transcribeSource(dir, sp, 'raw')).toBe(path.join(dir, 'tracks', 'a.ogg'));
		expect(transcribeSource(dir, sp, 'enhanced')).toBe(
			path.join(dir, 'tracks', 'enhanced', 'a.flac')
		);
		expect(transcribeSource(dir, sp, 'auto')).toMatch(/\.(ogg|flac)$/);
		expect(() => transcribeSource(dir, sp, 'loud' as any)).toThrow(/transcribe.source/);
	});
});

const pythonDescribe = hasPython ? describe : describe.skip;
pythonDescribe('whisper_local.py', () => {
	/** Run a snippet with the script's folder importable; stdout is JSON. */
	function py(code: string) {
		const r = spawnSync(
			PYTHON,
			[
				'-c',
				`import sys, json; sys.path.insert(0, ${JSON.stringify(path.dirname(WHISPER_PY))}); import whisper_local as w\n${code}`,
			],
			{ encoding: 'utf8' }
		);
		expect(r.status, r.stderr).toBe(0);
		return JSON.parse(r.stdout);
	}

	it('builds a short glossary prompt, without duplicates, within the character limit', () => {
		expect(py('print(json.dumps(w.build_prompt([])))')).toBe('');
		expect(py('print(json.dumps(w.build_prompt(["Davis", " davis ", "NebulaKit"])))')).toBe(
			'Glossary: Davis, NebulaKit.'
		);
		const long = py('print(json.dumps(w.build_prompt(["term%d" % i for i in range(500)])))');
		expect(long.length).toBeLessThanOrEqual(300);
		expect(long.startsWith('Glossary: term0, term1')).toBe(true);
	});

	it('plans auto as large-v3 on a GPU and the CPU model without one, and falls back to the CPU', () => {
		const plan = (gpus: number, args: string) =>
			py(`
import argparse, types
sys.modules['ctranslate2'] = types.SimpleNamespace(get_cuda_device_count=lambda: ${gpus})
w.preload_nvidia_libs = lambda: []
base = dict(model='auto', cpu_model='small', device='auto', compute_type='default', language='en', vocabulary=[], beam_size=5)
base.update(${args})
e = object.__new__(w.Engine)
e.args = argparse.Namespace(**base)
print(json.dumps(e.plan()))`);
		expect(plan(1, '{}')).toEqual([
			['large-v3', 'cuda', 'float16'],
			['small', 'cpu', 'int8'],
		]);
		expect(plan(0, '{}')).toEqual([['small', 'cpu', 'int8']]);
		expect(plan(1, "{'cpu_model': 'medium'}")).toEqual([
			['large-v3', 'cuda', 'float16'],
			['medium', 'cpu', 'int8'],
		]);
		expect(plan(1, "{'device': 'cpu'}")).toEqual([['small', 'cpu', 'int8']]);
		// A named model keeps its name on both devices.
		expect(plan(1, "{'model': 'medium'}")).toEqual([
			['medium', 'cuda', 'float16'],
			['medium', 'cpu', 'int8'],
		]);
	});

	/** Run the Engine with a stand-in faster_whisper whose GPU model fails the way a missing cuBLAS does. */
	function fallback(failAt: 'probe' | 'run' | 'load', extra = '') {
		return py(`
import argparse, types
class Seg:  # one decoded segment
    text = ' hi'; words = [types.SimpleNamespace(word=' hi', start=0.0, end=0.2)]
    no_speech_prob = 0.0; avg_logprob = -0.2; compression_ratio = 1.0
calls = []
class FakeModel:
    def __init__(self, name, device='cpu', compute_type='int8', **kw):
        self.device = device
        calls.append(('load', name, device, compute_type))
        if device == 'cuda' and '${failAt}' == 'load':
            raise RuntimeError('CUDA failed with error out of memory')
    def transcribe(self, audio, **kw):
        if self.device == 'cuda':
            n = sum(1 for c in calls if c[0] == 'encode' and c[1] == 'cuda')
            calls.append(('encode', 'cuda'))
            if '${failAt}' == 'probe' or (${failAt === 'run' ? 'n >= 1' : 'False'}):
                raise RuntimeError('Library libcublas.so.12 is not found or cannot be loaded')
        else:
            calls.append(('encode', 'cpu'))
        kw_seen.append(kw)
        return iter([Seg()]), None
kw_seen = []
sys.modules['faster_whisper'] = types.SimpleNamespace(WhisperModel=FakeModel)
sys.modules['ctranslate2'] = types.SimpleNamespace(get_cuda_device_count=lambda: 1)
w.preload_nvidia_libs = lambda: []
args = argparse.Namespace(model='auto', cpu_model='small', device='auto', compute_type='default', language='en', vocabulary=['Davis'], beam_size=5, **{})
e = w.Engine(args)
${extra}
print(json.dumps({'calls': calls, 'choice': e.choice, 'out': out if 'out' in dir() else None, 'kw': kw_seen[-1] if kw_seen else None}))`);
	}

	it('moves to the CPU when the GPU fails at load, at the first encode, or later', () => {
		for (const at of ['load', 'probe'] as const) {
			const r = fallback(at);
			expect(r.choice).toEqual(['small', 'cpu', 'int8']);
			expect(r.calls[0]).toEqual(['load', 'large-v3', 'cuda', 'float16']);
			expect(r.calls.at(-1)).toEqual(['load', 'small', 'cpu', 'int8']);
		}
		// The probe passes, the first real chunk fails: the chunk is retried on the CPU.
		const late = fallback(
			'run',
			'out = e.transcribe([0.0] * 16000)\nout = e.transcribe([0.0] * 16000)'
		);
		expect(late.choice).toEqual(['small', 'cpu', 'int8']);
		expect(late.out.words).toEqual([{ word: 'hi', start: 0, end: 0.2 }]);
	});

	it('decodes with the settings that stop loops and silence hallucinations, and the prompt', () => {
		const r = fallback('probe', 'out = e.transcribe([0.0] * 16000)');
		expect(r.kw).toMatchObject({
			beam_size: 5,
			condition_on_previous_text: false,
			word_timestamps: true,
			vad_filter: true,
			initial_prompt: 'Glossary: Davis.',
			no_speech_threshold: 0.6,
			compression_ratio_threshold: 2.4,
		});
		expect(r.kw.temperature.length).toBeGreaterThan(1);
		expect(r.kw.hallucination_silence_threshold).toBeGreaterThan(0);
	});

	it('finds pip CUDA libraries without LD_LIBRARY_PATH', () => {
		const root = path.join(tmp, 'sp');
		fs.mkdirSync(path.join(root, 'nvidia', 'cublas', 'lib'), { recursive: true });
		fs.mkdirSync(path.join(root, 'nvidia', 'cudnn', 'lib'), { recursive: true });
		const dirs = py(
			`sys.path.insert(0, ${JSON.stringify(root)})\nprint(json.dumps(w.nvidia_lib_dirs()))`
		);
		// A Python that has the real pip packages lists those as well; ours must be there, in order.
		const mine = dirs.filter((d: string) => d.startsWith(root));
		expect(mine).toEqual([
			path.join(root, 'nvidia', 'cublas', 'lib'),
			path.join(root, 'nvidia', 'cudnn', 'lib'),
		]);
	});

	it('says so, with exit code 3, when faster-whisper is not installed', () => {
		if (hasFasterWhisper) return;
		const r = spawnSync(PYTHON, [WHISPER_PY, '--audio', 'x.wav'], { encoding: 'utf8' });
		expect(r.status).toBe(3);
		expect(r.stderr).toMatch(/pip install faster-whisper/);
	});
});

const whisperCached =
	hasFasterWhisper &&
	fs.existsSync(
		path.join(
			process.env.HF_HOME || path.join(os.homedir(), '.cache', 'huggingface'),
			'hub',
			'models--Systran--faster-whisper-small'
		)
	);
(hasFfmpeg && whisperCached ? describe : describe.skip)(
	'whisper_local.py with a real model',
	() => {
		it('serves several chunks from one process: ready line, one answer per request, in order', async () => {
			const wav = path.join(tmp, 'tone.wav');
			spawnSync('ffmpeg', [
				'-v',
				'error',
				'-y',
				'-f',
				'lavfi',
				'-i',
				'sine=f=300:d=2',
				'-ar',
				'16000',
				'-ac',
				'1',
				wav,
			]);
			const input = [1, 2].map((id) => JSON.stringify({ id, audio: wav })).join('\n') + '\n';
			const r = spawnSync(
				PYTHON,
				[
					WHISPER_PY,
					'--serve',
					'--model',
					'auto',
					'--cpu-model',
					'small',
					'--device',
					'cpu',
				],
				{ input, encoding: 'utf8', timeout: 180_000 }
			);
			expect(r.status, r.stderr).toBe(0);
			const lines = r.stdout
				.trim()
				.split('\n')
				.map((l) => JSON.parse(l));
			expect(lines[0]).toMatchObject({ ready: true, model: 'small', device: 'cpu' });
			expect(lines.slice(1).map((l: any) => l.id)).toEqual([1, 2]);
			expect(lines[1].words).toEqual([]); // a tone is not speech: no invented words
			expect(r.stderr).toMatch(/using small on cpu/);
		}, 200_000);
	}
);
