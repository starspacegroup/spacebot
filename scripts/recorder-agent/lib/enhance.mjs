import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, run } from './ffmpeg.mjs';
import { AgentError, EXIT } from './errors.mjs';
import { readManifest, writeManifest, trackPath } from './session.mjs';

// Voice clean-up applied to every speaker's track before transcription, the waveform and
// the mixdown. The raw Ogg Opus track is never touched or deleted.

export const ENHANCE_DEFAULTS = Object.freeze({
	enabled: true,
	targetLufs: -16,
	truePeak: -1.5,
	lra: 11,
	highpassHz: 80,
	noiseReductionDb: 11,
});

/**
 * Discord voice is mono (the two channels are identical), and loudnorm costs time per channel,
 * so each track is downmixed to mono first. That halves the processing time and loses nothing.
 */
export const ENHANCE_PREFILTER = 'aformat=channel_layouts=mono';

/** Speakers processed at once: a quarter of the cores, 1 to 4. */
export function defaultConcurrency() {
	return Math.max(1, Math.min(4, Math.floor(os.cpus().length / 4)));
}

/** Where the processed tracks go, next to the raw ones. */
export const ENHANCED_DIR = 'tracks/enhanced';

/**
 * Settings from the job (the dashboard), then the config file, then the defaults.
 * `enhance` is a boolean; `target_lufs` a number between -30 and -5.
 * @param {{ job?: Record<string, any>, config?: Record<string, any>, flags?: { enhance?: boolean, targetLufs?: number } }} [sources]
 */
export function resolveEnhanceOptions({ job = {}, config = {}, flags = {} } = {}) {
	const pick = (/** @type {string} */ key, /** @type {unknown} */ flag) =>
		flag !== undefined
			? flag
			: job[key] !== undefined && job[key] !== null
				? job[key]
				: config[key];
	const enhance = pick('enhance', flags.enhance);
	const lufs = pick('target_lufs', flags.targetLufs);
	if (enhance !== undefined && typeof enhance !== 'boolean') {
		throw new AgentError(`enhance must be true or false (got ${JSON.stringify(enhance)}).`, {
			code: EXIT.USAGE,
		});
	}
	let targetLufs = ENHANCE_DEFAULTS.targetLufs;
	if (lufs !== undefined) {
		const n = Number(lufs);
		if (!Number.isFinite(n) || n < -30 || n > -5) {
			throw new AgentError(
				`target_lufs must be a number between -30 and -5 (got ${JSON.stringify(lufs)}).`,
				{
					code: EXIT.USAGE,
				}
			);
		}
		targetLufs = n;
	}
	return { enabled: enhance ?? ENHANCE_DEFAULTS.enabled, targetLufs };
}

/**
 * @typedef {{ input_i: number, input_tp: number, input_lra: number, input_thresh: number, target_offset: number }} Loudness
 */

/**
 * The ffmpeg audio filter chain for one track.
 *
 * 1. highpass at 80 Hz: removes rumble and handling noise.
 * 2. afftdn, nr=11 dB: gentle spectral noise reduction, low enough that voices stay natural.
 * 3. loudnorm to the target: integrated loudness, true peak -1.5 dBTP, LRA 11.
 *    Given `measured` (from a first pass) it runs in two-pass linear mode, which only applies
 *    one gain and so keeps the dynamics. Without it, it is the single-pass dynamic mode.
 *
 * @param {{ targetLufs?: number, measured?: Loudness | null }} [opts]
 */
export function buildEnhanceChain({
	targetLufs = ENHANCE_DEFAULTS.targetLufs,
	measured = null,
} = {}) {
	const { highpassHz, noiseReductionDb, truePeak, lra } = ENHANCE_DEFAULTS;
	const loudnorm = [`I=${targetLufs}`, `TP=${truePeak}`, `LRA=${lra}`];
	if (measured) {
		loudnorm.push(
			`measured_I=${measured.input_i}`,
			`measured_TP=${measured.input_tp}`,
			`measured_LRA=${measured.input_lra}`,
			`measured_thresh=${measured.input_thresh}`,
			`offset=${measured.target_offset}`,
			'linear=true'
		);
	}
	return [
		`highpass=f=${highpassHz}`,
		`afftdn=nr=${noiseReductionDb}:nf=-50`,
		`loudnorm=${loudnorm.join(':')}`,
	].join(',');
}

/** The pass-one chain: the same filters, with loudnorm only measuring. @param {number} targetLufs */
export function buildMeasureChain(targetLufs) {
	return `${buildEnhanceChain({ targetLufs })}:print_format=json`;
}

/**
 * Read the JSON block loudnorm prints at the end of a measuring pass.
 * Returns null when the track has no measurable speech (all silence).
 * @param {string} stderr
 * @returns {Loudness | null}
 */
export function parseLoudnorm(stderr) {
	const start = stderr.lastIndexOf('{');
	const end = stderr.lastIndexOf('}');
	if (start < 0 || end < start) {
		throw new AgentError('ffmpeg loudnorm printed no measurement.', { code: EXIT.FAILURE });
	}
	const raw = JSON.parse(stderr.slice(start, end + 1));
	const num = (/** @type {string} */ k) => Number(raw[k]);
	const m = {
		input_i: num('input_i'),
		input_tp: num('input_tp'),
		input_lra: num('input_lra'),
		input_thresh: num('input_thresh'),
		target_offset: num('target_offset'),
	};
	return Object.values(m).every(Number.isFinite) ? m : null;
}

/**
 * Process one track: measure, then apply. Writes FLAC at 48 kHz.
 * @param {string} input
 * @param {string} output
 * @param {{ targetLufs?: number }} [opts]
 * @returns {Promise<{ measured: Loudness | null, chain: string }>}
 */
export async function enhanceTrack(
	input,
	output,
	{ targetLufs = ENHANCE_DEFAULTS.targetLufs } = {}
) {
	const base = ['-hide_banner', '-nostdin', '-y'];
	const pass1 = await run(FFMPEG, [
		...base,
		'-loglevel',
		'info',
		'-i',
		input,
		'-af',
		`${ENHANCE_PREFILTER},${buildMeasureChain(targetLufs)}`,
		'-f',
		'null',
		'-',
	]);
	const measured = parseLoudnorm(pass1.stderr);
	// All silence: nothing to normalize, so only the filters that cannot amplify noise run.
	const chain = measured
		? buildEnhanceChain({ targetLufs, measured })
		: buildEnhanceChain({ targetLufs }).split(',').slice(0, 2).join(',');
	// loudnorm works at 192 kHz internally; bring it back to 48 kHz, in frames FLAC accepts
	// (on a short track loudnorm can emit one frame bigger than FLAC's block size limit).
	await run(FFMPEG, [
		...base,
		'-loglevel',
		'error',
		'-i',
		input,
		'-af',
		`${ENHANCE_PREFILTER},${chain},aresample=48000,asetnsamples=n=4096:p=0`,
		'-c:a',
		'flac',
		output,
	]);
	return { measured, chain };
}

/**
 * Integrated loudness of a file by EBU R128 (independent of loudnorm), for tests and `doctor`.
 * @param {string} file
 * @returns {Promise<{ lufs: number, truePeak: number }>}
 */
export async function measureLoudness(file) {
	const { stderr } = await run(FFMPEG, [
		'-hide_banner',
		'-nostdin',
		'-loglevel',
		'info',
		'-i',
		file,
		'-af',
		'ebur128=peak=true',
		'-f',
		'null',
		'-',
	]);
	const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
	const i = /I:\s+(-?[\d.]+|-inf)\s+LUFS/.exec(summary);
	const p = /Peak:\s+(-?[\d.]+|-inf)\s+dBFS/.exec(summary);
	return { lufs: i ? Number(i[1]) : -Infinity, truePeak: p ? Number(p[1]) : -Infinity };
}

/**
 * Enhance every speaker's track in a session and record it in the manifest. The raw track
 * stays where it is. Safe to run again: finished files are kept unless `force`.
 *
 * @param {string} dir
 * @param {{ enabled?: boolean, targetLufs?: number, force?: boolean, concurrency?: number, log?: import('./log.mjs').Logger }} [opts]
 */
export async function enhanceSession(
	dir,
	{
		enabled = true,
		targetLufs = ENHANCE_DEFAULTS.targetLufs,
		force = false,
		concurrency = defaultConcurrency(),
		log,
	} = {}
) {
	const manifest = readManifest(dir);
	if (!enabled) {
		for (const sp of manifest.speakers) delete sp.track_enhanced;
		manifest.enhance = { enabled: false };
		writeManifest(dir, manifest);
		return manifest;
	}
	fs.mkdirSync(path.join(dir, ENHANCED_DIR), { recursive: true });
	const results = {};
	const todo = manifest.speakers.filter((/** @type {any} */ sp) => {
		if (sp.skipped) return false;
		const rel = `${ENHANCED_DIR}/${sp.user_id}.flac`;
		const sameSettings =
			manifest.enhance?.enabled && manifest.enhance.target_lufs === targetLufs;
		return (
			force ||
			!(sameSettings && sp.track_enhanced === rel && fs.existsSync(path.join(dir, rel)))
		);
	});
	// loudnorm is the slow step and uses one core, so speakers are processed side by side.
	let next = 0;
	const worker = async () => {
		for (;;) {
			const sp = todo[next++];
			if (!sp) return;
			const rel = `${ENHANCED_DIR}/${sp.user_id}.flac`;
			const out = path.join(dir, rel);
			const { measured } = await enhanceTrack(
				trackPath(dir, sp, { raw: true }),
				`${out}.part.flac`,
				{ targetLufs }
			);
			fs.renameSync(`${out}.part.flac`, out);
			sp.track_enhanced = rel;
			results[sp.user_id] = measured ? Math.round(measured.input_i * 10) / 10 : null;
			log?.info(
				`Enhanced ${sp.name}: ${measured ? `${measured.input_i} LUFS in` : 'no speech to level'}, target ${targetLufs} LUFS.`
			);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
	manifest.enhance = {
		enabled: true,
		target_lufs: targetLufs,
		true_peak_dbtp: ENHANCE_DEFAULTS.truePeak,
		lra: ENHANCE_DEFAULTS.lra,
		chain: `${ENHANCE_PREFILTER},${buildEnhanceChain({ targetLufs })}`,
		measured_input_lufs: { ...(manifest.enhance?.measured_input_lufs ?? {}), ...results },
	};
	writeManifest(dir, manifest);
	return manifest;
}
