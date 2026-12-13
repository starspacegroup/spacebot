import fs from 'node:fs';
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

/**
 * Cut a speaker's timeline into pieces to transcribe: only around speech, each at most
 * `maxMs` long, never spanning a long silence.
 *
 * @param {Array<[number, number]>} intervals speaking intervals in ms
 * @param {number} durationMs
 * @param {{ maxMs: number, padMs?: number, maxGapMs?: number }} opts
 * @returns {Array<{ startMs: number, endMs: number }>}
 */
export function planChunks(intervals, durationMs, { maxMs, padMs = 300, maxGapMs = 15_000 }) {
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
	/** @type {Array<{ startMs: number, endMs: number }>} */
	const chunks = [];
	/** @type {{ startMs: number, endMs: number } | null} */
	let cur = null;
	for (const [a, b] of padded) {
		if (cur && a - cur.endMs <= maxGapMs && Math.max(b, cur.endMs) - cur.startMs <= maxMs) {
			cur.endMs = Math.max(cur.endMs, b);
			continue;
		}
		if (cur) chunks.push(cur);
		cur = { startMs: a, endMs: b };
		// One uninterrupted stretch longer than the limit is cut at the limit.
		while (cur.endMs - cur.startMs > maxMs) {
			chunks.push({ startMs: cur.startMs, endMs: cur.startMs + maxMs });
			cur = { startMs: cur.startMs + maxMs, endMs: cur.endMs };
		}
	}
	if (cur) chunks.push(cur);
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

export function defaultLocalCommand() {
	const python =
		process.env.SPACEBOT_RECORDER_PYTHON ||
		(process.platform === 'win32' ? 'python' : 'python3');
	return `${python} "{script}" --audio "{audio}" --model "{model}" --language "{language}"`;
}

/**
 * @typedef {{ word: string, start: number, end: number }} TimedWord
 * @typedef {{
 *   provider: 'none' | 'local' | 'spacebot',
 *   language?: string,
 *   command?: string,
 *   model?: string,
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

	/** @type {Array<TimedWord & { speaker: string }>} */
	const all = [];
	if (options.provider !== 'none') {
		for (const sp of speakers) {
			const cacheFile = path.join(work, `words-${sp.user_id}.json`);
			const cacheKey = `${options.provider}|${language}|${options.model ?? ''}`;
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
			const words = await transcribeTrack(dir, work, sp, manifest, language, options);
			fs.writeFileSync(cacheFile, JSON.stringify({ key: cacheKey, words }));
			all.push(...words.map((w) => ({ ...w, speaker: sp.user_id })));
			log?.info(`Transcribed ${sp.name}: ${words.length} words.`);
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
 * @returns {Promise<TimedWord[]>}
 */
async function transcribeTrack(dir, work, sp, manifest, language, options) {
	const provider = /** @type {'local' | 'spacebot'} */ (options.provider);
	const chunks = planChunks(sp.intervals, manifest.duration_ms, {
		maxMs: MAX_CHUNK_MS[provider],
	});
	const track = trackPath(dir, sp);
	if (provider === 'spacebot' && !options.client) {
		throw new AgentError('The spacebot transcription provider needs a server connection.', {
			code: EXIT.USAGE,
			hint: 'Run through `spacebot-recorder run`, or pick the local provider.',
		});
	}
	/** @type {TimedWord[]} */
	const words = [];
	let n = 0;
	for (const chunk of chunks) {
		const ext = provider === 'spacebot' ? 'ogg' : 'wav';
		const file = path.join(work, `${sp.user_id}-${n++}.${ext}`);
		const codec =
			provider === 'spacebot'
				? ['-c:a', 'libopus', '-b:a', '24k', '-f', 'ogg']
				: ['-c:a', 'pcm_s16le', '-f', 'wav'];
		await ffmpeg([
			'-ss',
			String(chunk.startMs / 1000),
			'-t',
			String((chunk.endMs - chunk.startMs) / 1000),
			'-i',
			track,
			'-ac',
			'1',
			'-ar',
			'16000',
			...codec,
			file,
		]);
		try {
			const result =
				provider === 'spacebot'
					? await sendToServer(file, manifest.session_id, language, options)
					: await runLocal(file, language, options);
			for (const w of cleanWords(result)) {
				words.push({
					word: w.word,
					start: w.start + chunk.startMs / 1000,
					end: w.end + chunk.startMs / 1000,
				});
			}
		} finally {
			fs.rmSync(file, { force: true });
		}
	}
	return words;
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

/** @param {string} file @param {string} language @param {TranscribeOptions} options */
async function runLocal(file, language, options) {
	const template = options.command || defaultLocalCommand();
	const args = fillCommand(splitCommand(template), {
		audio: file,
		language,
		model: options.model || 'small',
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
