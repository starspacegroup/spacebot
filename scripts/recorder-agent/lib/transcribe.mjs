import fs from 'node:fs';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentError, EXIT } from './errors.mjs';
import { ffmpeg, run } from './ffmpeg.mjs';
import { readManifest, trackPath } from './session.mjs';
import { groupCaptions, buildSrt, buildVtt, buildAss } from './captions.mjs';
import { loadTemplate, speakerColors } from './template.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WHISPER_SCRIPT = path.join(HERE, '..', 'whisper_local.py');
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Longest piece sent to each provider. The spacebot provider takes 10 minutes at most. */
const MAX_CHUNK_MS = { spacebot: 10 * 60_000, local: 30 * 60_000 };
/** Overlap of two local pieces cut out of one uninterrupted stretch of speech. */
const LOCAL_OVERLAP_MS = 4000;

export const SOURCES = ['auto', 'enhanced', 'raw'];
/** What `source: auto` means. See docs/recorder-agent.md for the measurements behind it. */
const AUTO_SOURCE = 'raw';
export const DEFAULT_MODEL = 'auto';
const MAX_VOCABULARY_TERMS = 40;

/**
 * Cut a speaker's timeline into pieces to transcribe: only around speech, each at most
 * `maxMs` long, never spanning a long silence.
 *
 * A piece ends in a silence whenever there is one: a new piece starts at the next burst of
 * speech rather than in the middle of a word. Only one uninterrupted stretch longer than `maxMs`
 * (a mic that never goes quiet) has to be cut mid-speech. Those pieces overlap by `overlapMs`
 * so a word at the cut is whole in one of them, and each piece *owns* a part of the timeline
 * (`ownStartMs`..`ownEndMs`): the owned parts tile the stretch exactly, and a word belongs to the
 * piece that owns its midpoint, so no word is lost or counted twice. Without an overlap
 * (`overlapMs: 0`) the pieces simply abut and own what they cover.
 *
 * @param {Array<[number, number]>} intervals speaking intervals in ms
 * @param {number} durationMs
 * @param {{ maxMs: number, padMs?: number, maxGapMs?: number, overlapMs?: number }} opts
 * @returns {Array<{ startMs: number, endMs: number, ownStartMs: number, ownEndMs: number }>}
 */
export function planChunks(
	intervals,
	durationMs,
	{ maxMs, padMs = 300, maxGapMs = 15_000, overlapMs = 0 }
) {
	const sorted = [...intervals]
		.sort((a, b) => a[0] - b[0])
		.map(([a, b]) => [Math.max(0, a - padMs), Math.min(durationMs, b + padMs)])
		.filter(([a, b]) => b > a);
	// Overlapping padded intervals become one, so chunks never overlap each other.
	/** @type {number[][]} */
	const padded = [];
	for (const iv of sorted) {
		const last = padded[padded.length - 1];
		if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
		else padded.push([iv[0], iv[1]]);
	}
	/** @type {Array<{ startMs: number, endMs: number, ownStartMs: number, ownEndMs: number }>} */
	const chunks = [];
	/** @type {{ startMs: number, endMs: number } | null} */
	let cur = null;
	/** @param {{ startMs: number, endMs: number }} c */
	const flush = (c) => {
		// An uninterrupted stretch longer than the limit is cut at the limit, with an overlap.
		const overlap = Math.min(overlapMs, Math.floor(maxMs / 4));
		let from = c.startMs;
		let lead = 0;
		while (c.endMs - (from - lead) > maxMs) {
			const cutAt = from + (maxMs - lead - overlap);
			chunks.push({
				startMs: from - lead,
				endMs: cutAt + overlap,
				ownStartMs: from,
				ownEndMs: cutAt,
			});
			from = cutAt;
			lead = overlap;
		}
		chunks.push({ startMs: from - lead, endMs: c.endMs, ownStartMs: from, ownEndMs: c.endMs });
	};
	for (const [a, b] of padded) {
		if (cur && a - cur.endMs <= maxGapMs && Math.max(b, cur.endMs) - cur.startMs <= maxMs) {
			cur.endMs = Math.max(cur.endMs, b);
			continue;
		}
		if (cur) flush(cur);
		cur = { startMs: a, endMs: b };
	}
	if (cur) flush(cur);
	return chunks;
}

/**
 * Split a command line into arguments: spaces separate, single or double quotes group.
 * There is no shell: nothing is expanded, so a file name cannot inject anything.
 * @param {string} line
 */
export function splitCommand(line) {
	/** @type {string[]} */
	const args = [];
	let cur = '';
	let quote = '';
	let has = false;
	for (const ch of line) {
		if (quote) {
			if (ch === quote) quote = '';
			else cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			has = true;
		} else if (/\s/.test(ch)) {
			if (has || cur) args.push(cur);
			cur = '';
			has = false;
		} else cur += ch;
	}
	if (quote)
		throw new AgentError(`Unbalanced quote in the transcribe command: ${line}`, {
			code: EXIT.USAGE,
		});
	if (has || cur) args.push(cur);
	return args;
}

/**
 * Fill {placeholders} in already-split arguments.
 * @param {string[]} args
 * @param {Record<string, string>} vars
 */
export function fillCommand(args, vars) {
	return args.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
}

/**
 * The command line that runs the bundled script on one file. It is the contract a custom
 * `transcribe.command` follows too; the agent itself uses the script's `--serve` mode instead,
 * which loads the model once for every chunk.
 */
export function defaultLocalCommand() {
	return `${pythonCommand()} "{script}" --audio "{audio}" --model "{model}" --language "{language}"`;
}

function pythonCommand() {
	return (
		process.env.SPACEBOT_RECORDER_PYTHON ||
		(process.platform === 'win32' ? 'python' : 'python3')
	);
}

/**
 * @typedef {{ word: string, start: number, end: number }} TimedWord
 * @typedef {{
 *   provider: 'none' | 'local' | 'spacebot',
 *   language?: string,
 *   command?: string,
 *   model?: string,
 *   cpuModel?: string,
 *   vocabulary?: string[] | string | false,
 *   source?: 'auto' | 'enhanced' | 'raw',
 *   script?: string,
 *   audioFilter?: string, // overrides the level filter (experiments)
 *   maxChunkMs?: number,
 *   template?: string,
 *   client?: Pick<import('./client.mjs').ServerClient, 'transcribeChunk'>,
 *   log?: import('./log.mjs').Logger,
 *   force?: boolean,
 *   userTemplateDir?: string,
 * }} TranscribeOptions
 */

/** @param {unknown} data @returns {TimedWord[]} */
function cleanWords(data) {
	const words = /** @type {any} */ (data)?.words;
	if (!Array.isArray(words)) {
		throw new AgentError('The transcription result has no "words" list.', {
			code: EXIT.FAILURE,
		});
	}
	return words
		.map((w) => ({
			word: String(w?.word ?? '').trim(),
			start: Number(w?.start),
			end: Number(w?.end),
		}))
		.filter((w) => w.word && Number.isFinite(w.start) && Number.isFinite(w.end));
}

/**
 * Terms that help the engine spell names right: the owner's list, the speakers' names and the
 * session title. Duplicates (ignoring case) and empty terms go; the list is capped.
 * @param {string[] | string | false | undefined} owner
 * @param {any} manifest
 */
export function buildVocabulary(owner, manifest) {
	// `vocabulary: false` turns the prompt off completely, the names and the title included.
	if (owner === false) return [];
	const own = Array.isArray(owner) ? owner : String(owner ?? '').split(/[,\n]/);
	const names = (manifest.speakers ?? [])
		.filter((/** @type {any} */ s) => !s.skipped)
		.map((/** @type {any} */ s) => s.name);
	const title = typeof manifest.title === 'string' ? manifest.title : '';
	const all = [...own, ...names, title.length <= 60 ? title : ''];
	/** @type {string[]} */
	const out = [];
	for (const raw of all) {
		const term = String(raw ?? '')
			.replace(/\s+/g, ' ')
			.trim();
		// A generic fallback name ("User 1234") only teaches the engine noise.
		if (!term || /^user\s*#?\d*$/i.test(term)) continue;
		if (!out.some((t) => t.toLowerCase() === term.toLowerCase())) out.push(term);
	}
	return out.slice(0, MAX_VOCABULARY_TERMS);
}

/**
 * Evens out loudness of a raw track on its way to the engine. Gain only, no EQ or compression of
 * the tone, so it does not depend on the clean-up chain. Measured: without it a quiet speaker
 * loses whole phrases (7.9% word errors against 2.2% with it, large-v3, Opus at 24-32 kbps);
 * the cleaned track, which is loudness-normalised, scores about the same (2.6-3.0%).
 */
export const LEVEL_FILTER = 'dynaudnorm=f=250:g=11:p=0.9:m=20';

/**
 * Which audio file of a speaker is transcribed, and the filter that evens its level (if any).
 *  - raw: the unprocessed Ogg Opus track, levelled by LEVEL_FILTER.
 *  - enhanced: the cleaned track as it is, when there is one (else raw).
 *  - auto: raw. It scored the same as the cleaned track and does not change when the clean-up
 *    chain does.
 * @param {string} dir
 * @param {any} speaker
 * @param {'auto' | 'enhanced' | 'raw' | undefined} source
 * @returns {{ file: string, filter: string | undefined }}
 */
export function transcribeInput(dir, speaker, source = 'auto') {
	if (!SOURCES.includes(source)) {
		throw new AgentError(
			`transcribe.source must be one of ${SOURCES.join(', ')} (got "${source}").`,
			{
				code: EXIT.USAGE,
			}
		);
	}
	const choice = source === 'auto' ? AUTO_SOURCE : source;
	const file = trackPath(dir, speaker, { raw: choice === 'raw' });
	return { file, filter: file === path.join(dir, speaker.track) ? LEVEL_FILTER : undefined };
}

/** The audio file only, see {@link transcribeInput}. */
export function transcribeSource(dir, speaker, source = 'auto') {
	return transcribeInput(dir, speaker, source).file;
}

/**
 * Transcribe every speaker's track and write transcript.json and the caption files.
 * @param {string} dir session directory
 * @param {TranscribeOptions} options
 */
export async function transcribeSession(dir, options) {
	const log = options.log;
	const manifest = readManifest(dir);
	const language = options.language ?? 'en';
	const tpl = loadTemplate(options.template ?? 'default', { userDir: options.userTemplateDir });
	const speakers = manifest.speakers.filter((/** @type {any} */ s) => !s.skipped);
	const colors = speakerColors(speakers, tpl.palette);
	const work = path.join(dir, 'work', 'transcribe');
	fs.mkdirSync(work, { recursive: true });

	const vocabulary = buildVocabulary(options.vocabulary, manifest);
	const model = options.model || DEFAULT_MODEL;
	// What changes the words: the provider, the language, the model, what it was told, and which audio.
	const cacheKey = [
		options.provider,
		language,
		model,
		options.source ?? 'auto',
		options.cpuModel ?? '',
		options.command ? 'custom' : '',
		crypto.createHash('sha1').update(JSON.stringify(vocabulary)).digest('hex').slice(0, 10),
	].join('|');

	/** @type {Array<TimedWord & { speaker: string }>} */
	const all = [];
	if (options.provider !== 'none') {
		/** @type {Awaited<ReturnType<typeof openEngine>> | null} */
		let engine = null;
		try {
			for (const sp of speakers) {
				const cacheFile = path.join(work, `words-${sp.user_id}.json`);
				if (!options.force && fs.existsSync(cacheFile)) {
					const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
					if (cached.key === cacheKey) {
						all.push(
							...cached.words.map((/** @type {TimedWord} */ w) => ({
								...w,
								speaker: sp.user_id,
							}))
						);
						log?.info(`Transcript for ${sp.name} reused from an earlier run.`);
						continue;
					}
				}
				// One engine for every speaker: a local model is loaded once per run.
				engine ??= await openEngine({
					...options,
					language,
					model,
					vocabulary,
					sessionId: manifest.session_id,
				});
				const words = await transcribeTrack(
					dir,
					work,
					sp,
					manifest,
					language,
					options,
					engine
				);
				fs.writeFileSync(cacheFile, JSON.stringify({ key: cacheKey, words }));
				all.push(...words.map((w) => ({ ...w, speaker: sp.user_id })));
				log?.info(`Transcribed ${sp.name}: ${words.length} words.`);
			}
		} finally {
			await engine?.close();
		}
	}

	const captions = groupCaptions(all);
	const info = Object.fromEntries(
		speakers.map((/** @type {any} */ s) => [
			s.user_id,
			{ name: s.name, color: colors[s.user_id] },
		])
	);
	const transcript = {
		session_id: manifest.session_id,
		title: manifest.title,
		language,
		provider: options.provider,
		generated_at: new Date().toISOString(),
		speakers: speakers.map((/** @type {any} */ s) => ({
			user_id: s.user_id,
			name: s.name,
			color: colors[s.user_id],
		})),
		words: all.sort((a, b) => a.start - b.start),
		captions,
	};
	fs.writeFileSync(
		path.join(dir, 'transcript.json'),
		JSON.stringify(transcript, null, '\t') + '\n'
	);
	fs.writeFileSync(path.join(dir, 'captions.srt'), buildSrt(captions, info));
	fs.writeFileSync(path.join(dir, 'captions.vtt'), buildVtt(captions, info));
	fs.writeFileSync(
		path.join(dir, 'captions.ass'),
		buildAss(captions, info, { font: tpl.font, karaoke: tpl.captions.karaoke })
	);
	return transcript;
}

/**
 * @param {string} dir
 * @param {string} work
 * @param {any} sp manifest speaker
 * @param {any} manifest
 * @param {string} language
 * @param {TranscribeOptions} options
 * @param {{ ext: string, codec: string[], transcribe: (file: string) => Promise<unknown> }} engine
 * @returns {Promise<TimedWord[]>}
 */
async function transcribeTrack(dir, work, sp, manifest, language, options, engine) {
	const provider = /** @type {'local' | 'spacebot'} */ (options.provider);
	const chunks = planChunks(sp.intervals, manifest.duration_ms, {
		maxMs:
			provider === 'local'
				? (options.maxChunkMs ?? MAX_CHUNK_MS.local)
				: MAX_CHUNK_MS[provider],
		overlapMs: provider === 'local' ? LOCAL_OVERLAP_MS : 0,
	});
	const input = transcribeInput(dir, sp, options.source);
	const filter = options.audioFilter ?? input.filter;
	/** @type {TimedWord[]} */
	const words = [];
	let n = 0;
	for (const chunk of chunks) {
		const file = path.join(work, `${sp.user_id}-${n++}.${engine.ext}`);
		await ffmpeg([
			'-ss',
			String(chunk.startMs / 1000),
			'-t',
			String((chunk.endMs - chunk.startMs) / 1000),
			'-i',
			input.file,
			'-ac',
			'1',
			'-ar',
			'16000',
			...(filter ? ['-af', filter] : []),
			...engine.codec,
			file,
		]);
		try {
			const result = await engine.transcribe(file);
			for (const w of cleanWords(result)) {
				const start = w.start + chunk.startMs / 1000;
				const end = w.end + chunk.startMs / 1000;
				// A word in an overlap belongs to the piece that owns its midpoint, once.
				const mid = ((start + end) / 2) * 1000;
				if (mid < chunk.ownStartMs || mid >= chunk.ownEndMs) continue;
				words.push({ word: w.word, start, end });
			}
		} finally {
			fs.rmSync(file, { force: true });
		}
	}
	return words;
}

/**
 * The speech-to-text engine of a run: spacebot's server, a custom command (run once per chunk),
 * or the bundled script (one process, one model load, every chunk).
 * @param {TranscribeOptions & { language: string, model: string, vocabulary: string[], sessionId?: string }} options
 */
async function openEngine(options) {
	const language = options.language;
	if (options.provider === 'spacebot') {
		if (!options.client) {
			throw new AgentError('The spacebot transcription provider needs a server connection.', {
				code: EXIT.USAGE,
				hint: 'Run through `spacebot-recorder run`, or pick the local provider.',
			});
		}
		const sessionId = options.sessionId ?? '';
		return {
			ext: 'ogg',
			codec: ['-c:a', 'libopus', '-b:a', '24k', '-f', 'ogg'],
			transcribe: (/** @type {string} */ file) =>
				sendToServer(file, sessionId, language, options),
			close: async () => {},
		};
	}
	const wav = ['-c:a', 'pcm_s16le', '-f', 'wav'];
	if (options.command) {
		return {
			ext: 'wav',
			codec: wav,
			transcribe: (/** @type {string} */ file) => runLocal(file, language, options),
			close: async () => {},
		};
	}
	const server = new WhisperServer({ ...options, script: options.script });
	await server.start();
	return {
		ext: 'wav',
		codec: wav,
		transcribe: (/** @type {string} */ file) => server.transcribe(file),
		close: () => server.close(),
	};
}

/**
 * The bundled script in `--serve` mode: started once, asked for one chunk after another.
 * Requests are answered in order, one at a time.
 */
export class WhisperServer {
	/** @param {{ language: string, model: string, cpuModel?: string, vocabulary: string[], log?: import('./log.mjs').Logger, script?: string, python?: string }} options */
	constructor(options) {
		this.options = options;
		this.nextId = 1;
		/** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
		this.pending = new Map();
		this.stderrTail = '';
		/** @type {any} */
		this.info = null;
		this.exited = false;
	}

	/** Spawn the script and wait until the model is loaded. */
	async start() {
		const o = this.options;
		const args = [
			o.script ?? WHISPER_SCRIPT,
			'--serve',
			'--model',
			o.model,
			'--language',
			o.language,
		];
		if (o.cpuModel) args.push('--cpu-model', o.cpuModel);
		for (const term of o.vocabulary) args.push('--vocabulary', term);
		const child = spawn(o.python ?? pythonCommand(), args, {
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		this.child = child;
		/** @type {{ resolve: (v: any) => void, reject: (e: Error) => void }} */
		let readyHandlers = { resolve: () => {}, reject: () => {} };
		const ready = new Promise((resolve, reject) => (readyHandlers = { resolve, reject }));
		this.readyHandlers = readyHandlers;
		child.stdin.on('error', () => {});
		readline.createInterface({ input: child.stderr }).on('line', (line) => {
			this.stderrTail = (this.stderrTail + line + '\n').slice(-3000);
			const m = /^whisper_local: (.*)$/.exec(line);
			if (m) o.log?.info(`Speech engine: ${m[1]}`);
		});
		readline.createInterface({ input: child.stdout }).on('line', (line) => {
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				return; // a stray library message on stdout
			}
			if (msg?.ready) {
				this.info = msg;
				readyHandlers.resolve(msg);
			} else if (this.pending.has(msg?.id)) {
				const p = /** @type {NonNullable<ReturnType<typeof this.pending.get>>} */ (
					this.pending.get(msg.id)
				);
				this.pending.delete(msg.id);
				if (msg.error) {
					p.reject(
						new AgentError(`Transcription failed: ${msg.error}`, { code: EXIT.FAILURE })
					);
				} else p.resolve(msg);
			}
		});
		child.on('error', (err) => {
			this.exited = true;
			const missing = /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT';
			this.failAll(
				missing
					? new AgentError(
							`${o.python ?? pythonCommand()} was not found on this machine.`,
							{
								code: EXIT.MISSING_DEPENDENCY,
								hint: 'Install Python 3 and `pip install faster-whisper`, or set SPACEBOT_RECORDER_PYTHON, or set transcribe.command to another engine.',
							}
						)
					: err
			);
		});
		child.on('close', (code) => {
			this.exited = true;
			if (code === 3 || /faster-whisper is not installed/.test(this.stderrTail)) {
				this.failAll(
					new AgentError('Local transcription needs faster-whisper.', {
						code: EXIT.MISSING_DEPENDENCY,
						hint: 'Install it with: pip install faster-whisper   (or set transcribe.command to another engine).',
					})
				);
			} else if (code !== 0) {
				this.failAll(
					new AgentError(
						`The speech engine stopped (exit code ${code}).\n${this.stderrTail.trim().split('\n').slice(-8).join('\n')}`,
						{ code: EXIT.FAILURE }
					)
				);
			} else this.failAll(new Error('The speech engine ended before answering.'));
		});
		await ready;
		const i = this.info;
		this.options.log?.info(`Transcribing with ${i.model} on ${i.device} (${i.compute_type}).`);
	}

	/** @param {Error} err */
	failAll(err) {
		this.readyHandlers?.reject(err);
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
	}

	/** @param {string} file @returns {Promise<{ words: TimedWord[], text: string }>} */
	transcribe(file) {
		if (this.exited) return Promise.reject(new Error('The speech engine is not running.'));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.child.stdin.write(JSON.stringify({ id, audio: file }) + '\n');
		});
	}

	/** End the run: closing stdin tells the script to finish. */
	async close() {
		if (!this.child || this.exited) return;
		const done = new Promise((resolve) => this.child.once('close', resolve));
		this.child.stdin.end();
		const timer = setTimeout(() => this.child.kill(), 5000);
		await done;
		clearTimeout(timer);
	}
}

/** @param {string} file @param {string} sessionId @param {string} language @param {TranscribeOptions} options */
async function sendToServer(file, sessionId, language, options) {
	const audio = fs.readFileSync(file);
	if (audio.length > MAX_UPLOAD_BYTES) {
		throw new AgentError(
			`A transcription chunk is ${Math.round(audio.length / 1e6)} MB, over the 25 MB limit.`,
			{
				code: EXIT.FAILURE,
			}
		);
	}
	return /** @type {NonNullable<TranscribeOptions['client']>} */ (options.client).transcribeChunk(
		sessionId,
		audio,
		{
			language,
			contentType: 'audio/ogg',
		}
	);
}

/**
 * A custom `transcribe.command`: run once per chunk, the template's {audio} {language}
 * {model} {script} filled in. It must print the words as JSON on its last stdout line.
 * @param {string} file @param {string} language @param {TranscribeOptions} options
 */
async function runLocal(file, language, options) {
	const template = options.command || defaultLocalCommand();
	const args = fillCommand(splitCommand(template), {
		audio: file,
		language,
		model: options.model || DEFAULT_MODEL,
		script: WHISPER_SCRIPT,
	});
	const [cmd, ...rest] = args;
	let stdout;
	try {
		({ stdout } = await run(cmd, rest));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/code 3/.test(message) || /faster-whisper/.test(message)) {
			throw new AgentError('Local transcription needs faster-whisper.', {
				code: EXIT.MISSING_DEPENDENCY,
				hint: 'Install it with: pip install faster-whisper   (or set transcribe.command to another engine).',
			});
		}
		throw err;
	}
	try {
		return JSON.parse(stdout.toString().trim().split('\n').at(-1) ?? '');
	} catch {
		throw new AgentError(
			`The transcribe command did not print JSON: ${stdout.toString().slice(0, 200)}`,
			{
				code: EXIT.FAILURE,
				hint: 'It must print {"words":[{"word","start","end"}],"text":"..."} on its last stdout line.',
			}
		);
	}
}
