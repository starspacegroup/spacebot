import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, run } from './ffmpeg.mjs';
import { AgentError, EXIT } from './errors.mjs';
import { readManifest, writeManifest, trackPath } from './session.mjs';

// Voice clean-up applied to every speaker's track before transcription, the waveform and
// the mixdown. The raw Ogg Opus track is never touched or deleted.
//
// Two chains. The clean-up chain is high-pass, noise reduction, loudness. The polish chain
// (`polish`, off by default: David preferred the clean-up by ear) adds a vocal EQ, a de-esser, a gentle expander and compressor and
// a final peak limiter between the noise reduction and the loudness step. Both end in a
// two-pass loudnorm to the target.

export const ENHANCE_DEFAULTS = Object.freeze({
	enabled: true,
	polish: false,
	targetLufs: -14,
	truePeak: -1.5,
	lra: 11,
	highpassHz: 80,
	noiseReductionDb: 20,
	noiseFloorDb: -45,
	/** Sample-peak ceiling (linear, 0.3 is about -10.5 dBFS) the plain clean-up shaves speech peaks to before loudnorm. */
	peakLimit: 0.3,
});

/**
 * The polish stages, as measured on a real 61 s Discord recording (see docs/recorder-agent.md).
 * Everything after the stage gain is level-aware: the track is first brought to the target
 * loudness, so the thresholds below sit at fixed distances from the speech level whatever the
 * speaker's microphone gain was.
 *
 * - EQ: -2 dB at 250 Hz (Q 0.7) takes out proximity "mud"; +2.5 dB at 3.5 kHz (Q 0.9) adds
 *   presence. There is no "air" shelf: Discord's Opus voice carries almost nothing above 8 kHz
 *   (measured 17 dB below the 5-8 kHz band, nothing above 12 kHz), and boosting an empty band
 *   only raises codec noise.
 * - De-esser: ffmpeg's own `deesser` measured as doing nothing at mild settings and adding
 *   noise above 20 kHz at strong ones, so this is a split-band one: a 4th-order Linkwitz-Riley
 *   split at 6.5 kHz and a fast compressor on the top band only.
 * - Expander (agate, downward, 2.5:1, at most 12 dB deep, soft knee): keeps breaths and room
 *   noise from coming up by as much as the compressor would otherwise lift them.
 * - Compressor: 2.2:1 above -16 dB, soft knee, 15 ms attack, 150 ms release, +2 dB make-up.
 * - Limiter: a sample-peak safety at 0.83 (-1.6 dBFS) after the loudness step.
 */
export const POLISH_DEFAULTS = Object.freeze({
	mudHz: 250,
	mudQ: 0.7,
	mudDb: -2,
	presenceHz: 3500,
	presenceQ: 0.9,
	presenceDb: 2.5,
	deEssSplitHz: 6500,
	deEssThresholdDb: -34,
	deEssRatio: 3,
	expanderThresholdDb: -30,
	expanderRatio: 2.5,
	expanderRangeDb: -12,
	compThresholdDb: -16,
	compRatio: 2.2,
	compAttackMs: 15,
	compReleaseMs: 150,
	compKnee: 3,
	compMakeupDb: 2,
	limiter: 0.83,
	/** The stage gain is clamped to this range (dB) so a near-silent track is not blown up. */
	stageGainMinDb: -24,
	stageGainMaxDb: 30,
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
 * `enhance` and `polish` are booleans; `target_lufs` a number between -30 and -5.
 * @param {{ job?: Record<string, any>, config?: Record<string, any>, flags?: { enhance?: boolean, polish?: boolean, targetLufs?: number } }} [sources]
 */
export function resolveEnhanceOptions({ job = {}, config = {}, flags = {} } = {}) {
	const pick = (/** @type {string} */ key, /** @type {unknown} */ flag) =>
		flag !== undefined
			? flag
			: job[key] !== undefined && job[key] !== null
				? job[key]
				: config[key];
	const enhance = pick('enhance', flags.enhance);
	const polish = pick('polish', flags.polish);
	const lufs = pick('target_lufs', flags.targetLufs);
	if (enhance !== undefined && typeof enhance !== 'boolean') {
		throw new AgentError(`enhance must be true or false (got ${JSON.stringify(enhance)}).`, {
			code: EXIT.USAGE,
		});
	}
	if (polish !== undefined && typeof polish !== 'boolean') {
		throw new AgentError(`polish must be true or false (got ${JSON.stringify(polish)}).`, {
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
	return {
		enabled: enhance ?? ENHANCE_DEFAULTS.enabled,
		polish: polish ?? ENHANCE_DEFAULTS.polish,
		targetLufs,
	};
}

/**
 * @typedef {{ input_i: number, input_tp: number, input_lra: number, input_thresh: number, target_offset: number }} Loudness
 */

/** The clean-up filters that run on every track: high-pass at 80 Hz, then gentle spectral noise reduction. */
export function buildCleanupChain() {
	const { highpassHz, noiseReductionDb, noiseFloorDb } = ENHANCE_DEFAULTS;
	// tn=1 makes afftdn keep tracking the noise while the speaker talks, which is what lowers the
	// hiss between words (measured on a real clip: 2 to 3 dB lower than a fixed estimate).
	return `highpass=f=${highpassHz},afftdn=nr=${noiseReductionDb}:nf=${noiseFloorDb}:tn=1`;
}

/** The vocal EQ: less mud around 250 Hz, a little presence around 3.5 kHz. */
export function buildVocalEq() {
	const p = POLISH_DEFAULTS;
	return [
		`equalizer=f=${p.mudHz}:t=q:w=${p.mudQ}:g=${p.mudDb}`,
		`equalizer=f=${p.presenceHz}:t=q:w=${p.presenceQ}:g=${p.presenceDb}`,
	].join(',');
}

/** What the polish chain does to the dynamics, after the stage gain: de-ess, expand, compress. */
export function buildDynamicsChain() {
	const p = POLISH_DEFAULTS;
	const deEss = [
		`acrossover=split=${p.deEssSplitHz}:order=4th[ds_lo][ds_hi]`,
		`[ds_hi]acompressor=threshold=${p.deEssThresholdDb}dB:ratio=${p.deEssRatio}:attack=2:release=40:knee=2:makeup=1[ds_hc]`,
		'[ds_lo][ds_hc]amix=inputs=2:normalize=0:duration=longest',
	].join(';');
	const expander = `agate=threshold=${p.expanderThresholdDb}dB:ratio=${p.expanderRatio}:range=${p.expanderRangeDb}dB:attack=10:release=300:knee=6`;
	const comp = `acompressor=threshold=${p.compThresholdDb}dB:ratio=${p.compRatio}:attack=${p.compAttackMs}:release=${p.compReleaseMs}:knee=${p.compKnee}:makeup=${p.compMakeupDb}dB`;
	return [deEss, expander, comp].join(',');
}

/** The final peak limiter of the polish chain (sample peak, no auto-level). */
export function buildLimiter() {
	return `alimiter=limit=${POLISH_DEFAULTS.limiter}:level=0:attack=5:release=50`;
}

/** Shown in the manifest and the docs where the per-track stage gain goes. */
export const STAGE_GAIN_TEMPLATE = 'volume=<stage_gain_db>dB';

/**
 * The ffmpeg audio filter chain for one track (after the mono downmix).
 *
 * Clean-up (`polish: false`):
 * 1. highpass at 80 Hz: removes rumble and handling noise.
 * 2. afftdn, nr=20 dB with noise tracking: spectral noise reduction that keeps following the noise.
 * 3. loudnorm to the target: integrated loudness, true peak -1.5 dBTP, LRA 11.
 *
 * Polish (the default) puts these between 2 and 3: the vocal EQ, a stage gain that brings the
 * track to the target loudness so the next thresholds are level-aware, the split-band de-esser,
 * the expander and the compressor; and a peak limiter after loudnorm.
 *
 * Given `measured` (from a first pass) loudnorm runs in two-pass linear mode when it can,
 * which only applies one gain and so keeps the dynamics; if the track's loudness range or
 * peaks do not allow that, loudnorm itself falls back to its dynamic mode. Without `measured`
 * it is the single-pass dynamic mode.
 *
 * @param {{ targetLufs?: number, measured?: Loudness | null, polish?: boolean, stageGainDb?: number | null, measure?: boolean }} [opts]
 *   `stageGainDb` is the per-track stage gain; left out, the chain shows a `<stage_gain_db>` placeholder.
 *   `measure` leaves off everything after loudnorm (the first, measuring pass).
 */
export function buildEnhanceChain({
	targetLufs = ENHANCE_DEFAULTS.targetLufs,
	measured = null,
	polish = ENHANCE_DEFAULTS.polish,
	stageGainDb = null,
	measure = false,
} = {}) {
	const { truePeak, lra } = ENHANCE_DEFAULTS;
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
	const stage =
		stageGainDb === null ? STAGE_GAIN_TEMPLATE : `volume=${Number(stageGainDb).toFixed(2)}dB`;
	return [
		buildCleanupChain(),
		// Speech peaks sit 15 to 20 dB above its loudness, and loudnorm may not exceed the true-peak
		// ceiling, so without this a -14 LUFS target is not reachable. Shaving only the peaks makes
		// it louder without squashing the rest.
		...(polish
			? []
			: [`alimiter=limit=${ENHANCE_DEFAULTS.peakLimit}:level=0:attack=5:release=60`]),
		...(polish ? [buildVocalEq(), stage, buildDynamicsChain()] : []),
		`loudnorm=${loudnorm.join(':')}`,
		...(polish && !measure ? ['aresample=48000', buildLimiter()] : []),
	].join(',');
}

/**
 * The pass-one chain: the same filters, with loudnorm only measuring.
 * @param {number} targetLufs
 * @param {{ polish?: boolean, stageGainDb?: number | null }} [opts]
 */
export function buildMeasureChain(
	targetLufs,
	{ polish = ENHANCE_DEFAULTS.polish, stageGainDb = null } = {}
) {
	return `${buildEnhanceChain({ targetLufs, polish, stageGainDb, measure: true })}:print_format=json`;
}

/**
 * The pass that sets the stage gain: the track's loudness after the high-pass and the vocal
 * EQ, by EBU R128 (the noise reduction is left out; it changes the loudness by well under
 * 0.1 LU and is the slow step).
 */
export function buildLevelChain() {
	return `highpass=f=${ENHANCE_DEFAULTS.highpassHz},${buildVocalEq()},ebur128=peak=true`;
}

/**
 * The stage gain in dB that takes a track of loudness `inputLufs` to the target.
 * @param {number} inputLufs
 * @param {number} targetLufs
 */
export function stageGainFor(inputLufs, targetLufs) {
	const { stageGainMinDb, stageGainMaxDb } = POLISH_DEFAULTS;
	const g = targetLufs - inputLufs;
	return Math.round(Math.min(stageGainMaxDb, Math.max(stageGainMinDb, g)) * 100) / 100;
}

/** The two chains as shown in the docs and the manifest (the stage gain and the measured values are per track). */
export const CLEANUP_CHAIN = `${ENHANCE_PREFILTER},${buildEnhanceChain({ polish: false })}`;
export const POLISH_CHAIN = `${ENHANCE_PREFILTER},${buildEnhanceChain({ polish: true })}`;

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
 *
 * With `polish` there is one more, cheap, pass first: it measures the track's loudness so the
 * stage gain can bring it to the target before the compressor sees it. A track with no speech
 * is only filtered by the clean-up chain, never levelled or polished.
 *
 * @param {string} input
 * @param {string} output
 * @param {{ targetLufs?: number, polish?: boolean }} [opts]
 * @returns {Promise<{ measured: Loudness | null, chain: string, polished: boolean, stageGainDb: number | null }>}
 */
export async function enhanceTrack(
	input,
	output,
	{ targetLufs = ENHANCE_DEFAULTS.targetLufs, polish = ENHANCE_DEFAULTS.polish } = {}
) {
	const base = ['-hide_banner', '-nostdin', '-y'];
	/** @param {string} chain */
	const measure = async (chain) =>
		parseLoudnorm(
			(
				await run(FFMPEG, [
					...base,
					'-loglevel',
					'info',
					'-i',
					input,
					'-af',
					`${ENHANCE_PREFILTER},${chain}`,
					'-f',
					'null',
					'-',
				])
			).stderr
		);
	/** @type {number | null} */
	let stageGainDb = null;
	if (polish) {
		const level = parseEbur128(
			(
				await run(FFMPEG, [
					...base,
					'-loglevel',
					'info',
					'-i',
					input,
					'-af',
					`${ENHANCE_PREFILTER},${buildLevelChain()}`,
					'-f',
					'null',
					'-',
				])
			).stderr
		);
		if (Number.isFinite(level.lufs)) stageGainDb = stageGainFor(level.lufs, targetLufs);
	}
	const polished = polish && stageGainDb !== null;
	const measured = await measure(
		buildMeasureChain(targetLufs, { polish: polished, stageGainDb })
	);
	// All silence: nothing to normalize, so only the filters that cannot amplify noise run.
	const chain = measured
		? buildEnhanceChain({ targetLufs, measured, polish: polished, stageGainDb })
		: buildCleanupChain();
	// loudnorm works at 192 kHz internally; bring it back to 48 kHz, in frames FLAC accepts
	// (on a short track loudnorm can emit one frame bigger than FLAC's block size limit).
	// The polish chain already resamples and limits at the end of its own chain.
	const tail = measured && polished ? '' : 'aresample=48000,';
	await run(FFMPEG, [
		...base,
		'-loglevel',
		'error',
		'-i',
		input,
		'-af',
		`${ENHANCE_PREFILTER},${chain},${tail}asetnsamples=n=4096:p=0`,
		'-c:a',
		'flac',
		output,
	]);
	const usedPolish = Boolean(measured && polished);
	return { measured, chain, polished: usedPolish, stageGainDb: usedPolish ? stageGainDb : null };
}

/**
 * The integrated loudness and peak from the summary an `ebur128=peak=true` run prints.
 * @param {string} stderr
 * @returns {{ lufs: number, truePeak: number }}
 */
export function parseEbur128(stderr) {
	const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
	const i = /I:\s+(-?[\d.]+|-inf)\s+LUFS/.exec(summary);
	const p = /Peak:\s+(-?[\d.]+|-inf)\s+dBFS/.exec(summary);
	const num = (/** @type {RegExpExecArray | null} */ m) =>
		m && m[1] !== '-inf' ? Number(m[1]) : -Infinity;
	return { lufs: num(i), truePeak: num(p) };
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
	return parseEbur128(stderr);
}

/**
 * Enhance every speaker's track in a session and record it in the manifest. The raw track
 * stays where it is. Safe to run again: finished files are kept unless `force`.
 *
 * @param {string} dir
 * @param {{ enabled?: boolean, polish?: boolean, targetLufs?: number, force?: boolean, concurrency?: number, log?: import('./log.mjs').Logger }} [opts]
 */
export async function enhanceSession(
	dir,
	{
		enabled = true,
		polish = ENHANCE_DEFAULTS.polish,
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
	/** @type {Record<string, number | null>} */
	const stageGains = {};
	const todo = manifest.speakers.filter((/** @type {any} */ sp) => {
		if (sp.skipped) return false;
		const rel = `${ENHANCED_DIR}/${sp.user_id}.flac`;
		// An older manifest has no `polish` key: it was made by the clean-up chain.
		const sameSettings =
			manifest.enhance?.enabled &&
			manifest.enhance.target_lufs === targetLufs &&
			Boolean(manifest.enhance.polish) === polish;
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
			const r = await enhanceTrack(trackPath(dir, sp, { raw: true }), `${out}.part.flac`, {
				targetLufs,
				polish,
			});
			const { measured } = r;
			stageGains[sp.user_id] = r.stageGainDb;
			fs.renameSync(`${out}.part.flac`, out);
			sp.track_enhanced = rel;
			results[sp.user_id] = measured ? Math.round(measured.input_i * 10) / 10 : null;
			log?.info(
				`Enhanced ${sp.name}${r.polished ? ' (polished)' : ''}: ${measured ? `${measured.input_i} LUFS in` : 'no speech to level'}, target ${targetLufs} LUFS.`
			);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
	manifest.enhance = {
		enabled: true,
		polish,
		target_lufs: targetLufs,
		true_peak_dbtp: ENHANCE_DEFAULTS.truePeak,
		lra: ENHANCE_DEFAULTS.lra,
		chain: `${ENHANCE_PREFILTER},${buildEnhanceChain({ targetLufs, polish })}`,
		measured_input_lufs: { ...(manifest.enhance?.measured_input_lufs ?? {}), ...results },
		...(polish
			? {
					// The gain that brought each track to the target before the compressor; null for a track with no speech.
					stage_gain_db: { ...(manifest.enhance?.stage_gain_db ?? {}), ...stageGains },
				}
			: {}),
	};
	writeManifest(dir, manifest);
	return manifest;
}
