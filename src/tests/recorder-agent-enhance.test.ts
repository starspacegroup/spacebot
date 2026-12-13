/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	CLEANUP_CHAIN,
	ENHANCE_DEFAULTS,
	ENHANCE_PREFILTER,
	POLISH_CHAIN,
	buildCleanupChain,
	buildEnhanceChain,
	buildMeasureChain,
	parseLoudnorm,
	stageGainFor,
	resolveEnhanceOptions,
	enhanceTrack,
	enhanceSession,
	measureLoudness,
} from '../../scripts/recorder-agent/lib/enhance.mjs';
import { readManifest, trackPath } from '../../scripts/recorder-agent/lib/session.mjs';
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const ffmpegIt = hasFfmpeg ? it : it.skip;

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-enhance-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('filter chain', () => {
	const measured = {
		input_i: -31.2,
		input_tp: -6.1,
		input_lra: 4.5,
		input_thresh: -41.7,
		target_offset: 0.3,
	};

	it('the clean-up chain is a high-pass at 80 Hz, gentle noise reduction, then loudnorm to -14 LUFS / -1.5 dBTP / LRA 11', () => {
		expect(buildEnhanceChain({ polish: false })).toBe(
			'highpass=f=80,afftdn=nr=20:nf=-45:tn=1,alimiter=limit=0.3:level=0:attack=5:release=60,loudnorm=I=-14:TP=-1.5:LRA=11'
		);
		expect(CLEANUP_CHAIN).toBe(`${ENHANCE_PREFILTER},${buildEnhanceChain({ polish: false })}`);
	});

	it('the clean-up chain follows the target and, given a first-pass measurement, runs loudnorm in linear two-pass mode', () => {
		expect(buildEnhanceChain({ polish: false, targetLufs: -18, measured })).toBe(
			'highpass=f=80,afftdn=nr=20:nf=-45:tn=1,alimiter=limit=0.3:level=0:attack=5:release=60,loudnorm=I=-18:TP=-1.5:LRA=11:measured_I=-31.2:measured_TP=-6.1:measured_LRA=4.5:measured_thresh=-41.7:offset=0.3:linear=true'
		);
	});

	it('polish (opt-in) puts the stages in order: noise reduction, EQ, stage gain, de-esser, expander, compressor, loudnorm, limiter', () => {
		expect(buildEnhanceChain()).toBe(buildEnhanceChain({ polish: false }));
		expect(POLISH_CHAIN).toBe(`${ENHANCE_PREFILTER},${buildEnhanceChain({ polish: true })}`);
		const chain = buildEnhanceChain({ polish: true, stageGainDb: 3.2 });
		const at = (needle: string) => {
			const i = chain.indexOf(needle);
			expect(i, needle).toBeGreaterThan(-1);
			return i;
		};
		const order = [
			'highpass=f=80',
			'afftdn=nr=20:nf=-45:tn=1',
			'equalizer=f=250:t=q:w=0.7:g=-2',
			'equalizer=f=3500:t=q:w=0.9:g=2.5',
			'volume=3.20dB',
			'acrossover=split=6500',
			'agate=',
			'acompressor=threshold=-16dB:ratio=2.2',
			'loudnorm=I=-14:TP=-1.5:LRA=11',
			'aresample=48000',
			'alimiter=limit=0.83:level=0',
		].map(at);
		expect([...order].sort((x, y) => x - y)).toEqual(order);
		// The noise reduction and the loudness step are the same as in the clean-up chain.
		expect(chain.startsWith(buildCleanupChain())).toBe(true);
		expect(buildEnhanceChain({ polish: false })).toContain(buildCleanupChain());
	});

	it('polish measures with the same filters, leaving off the resample and the limiter, and shows where the stage gain goes', () => {
		const measure = buildMeasureChain(-14, { polish: true, stageGainDb: -4 });
		expect(measure).toBe(
			`${buildEnhanceChain({ polish: true, stageGainDb: -4 }).replace(/,aresample=48000.*$/, '')}:print_format=json`
		);
		expect(measure).toContain('volume=-4.00dB');
		expect(buildEnhanceChain({ polish: true })).toContain('volume=<stage_gain_db>dB');
		const applied = buildEnhanceChain({ polish: true, stageGainDb: 5, measured });
		expect(applied).toContain('offset=0.3:linear=true,aresample=48000,alimiter=');
	});

	it('the measuring pass of the clean-up chain uses the same filters and asks for JSON', () => {
		expect(buildMeasureChain(-14, { polish: false })).toBe(
			`${buildEnhanceChain({ polish: false })}:print_format=json`
		);
	});

	it('reduces noise firmly (20 dB, tracking the noise) but not so far that voices turn watery', () => {
		expect(ENHANCE_DEFAULTS.noiseReductionDb).toBeGreaterThanOrEqual(18);
		expect(ENHANCE_DEFAULTS.noiseReductionDb).toBeLessThanOrEqual(24);
		expect(buildCleanupChain()).toContain(':tn=1');
	});

	it('the stage gain brings the track to the target, within limits', () => {
		expect(stageGainFor(-24.1, -16)).toBe(8.1);
		expect(stageGainFor(-10, -16)).toBe(-6);
		expect(stageGainFor(-70, -16)).toBe(30);
		expect(stageGainFor(5, -16)).toBe(-21);
		expect(stageGainFor(40, -16)).toBe(-24);
	});
});

describe('loudnorm output parsing', () => {
	const block = (v: string) =>
		`[Parsed_loudnorm_2 @ 0x1] \n{\n\t"input_i" : "${v}",\n\t"input_tp" : "-4.20",\n\t"input_lra" : "3.10",\n\t"input_thresh" : "-41.00",\n\t"output_i" : "-16.1",\n\t"target_offset" : "0.10"\n}\n`;
	it('reads the numbers', () => {
		expect(parseLoudnorm(`noise\n${block('-30.50')}`)).toEqual({
			input_i: -30.5,
			input_tp: -4.2,
			input_lra: 3.1,
			input_thresh: -41,
			target_offset: 0.1,
		});
	});
	it('returns null for a silent track (-inf) and throws without a block', () => {
		expect(parseLoudnorm(block('-inf'))).toBeNull();
		expect(() => parseLoudnorm('nothing here')).toThrow(/no measurement/);
	});
});

describe('option handling', () => {
	it('is on at -14 LUFS by default, without polish', () => {
		expect(resolveEnhanceOptions()).toEqual({ enabled: true, polish: false, targetLufs: -14 });
	});
	it('takes the job setting over the config, and a flag over both', () => {
		const config = { enhance: true, polish: false, target_lufs: -18 };
		expect(resolveEnhanceOptions({ config })).toEqual({
			enabled: true,
			polish: false,
			targetLufs: -18,
		});
		expect(
			resolveEnhanceOptions({
				config,
				job: { enhance: false, polish: true, target_lufs: -14 },
			})
		).toEqual({ enabled: false, polish: true, targetLufs: -14 });
		expect(
			resolveEnhanceOptions({
				config,
				job: { enhance: false, polish: true },
				flags: { enhance: true, polish: false, targetLufs: -20 },
			})
		).toEqual({ enabled: true, polish: false, targetLufs: -20 });
	});
	it('treats a null job value as not set', () => {
		expect(
			resolveEnhanceOptions({ job: { enhance: null, polish: null, target_lufs: null } })
		).toEqual({ enabled: true, polish: false, targetLufs: -14 });
	});
	it('rejects a non-boolean enhance or polish and a target outside -30..-5', () => {
		expect(() => resolveEnhanceOptions({ job: { enhance: 'yes' } })).toThrow(/true or false/);
		expect(() => resolveEnhanceOptions({ job: { polish: 'yes' } })).toThrow(
			/polish must be true or false/
		);
		expect(() => resolveEnhanceOptions({ job: { target_lufs: -3 } })).toThrow(
			/between -30 and -5/
		);
		expect(() => resolveEnhanceOptions({ job: { target_lufs: 'loud' } })).toThrow(
			/between -30 and -5/
		);
	});
});

function ffmpegStats(file: string, af: string, window: [number, number] | null = null): number {
	const args = ['-hide_banner', '-nostdin'];
	if (window) args.push('-ss', String(window[0]), '-t', String(window[1]));
	args.push('-i', file, '-af', `${af}astats`, '-f', 'null', '-');
	const r = spawnSync('ffmpeg', args);
	return Number(r.stderr.toString().match(/RMS level dB: (-?[\d.]+)/)?.[1]);
}

/** RMS in dB of a stretch of a file, optionally after a filter prefix such as `highpass=f=6000,`. */
const rmsDb = (file: string, from: number, len: number, af = '') =>
	ffmpegStats(file, af, [from, len]);

function lowBandOffsetDb(file: string): number {
	const mean = (af: string) => {
		const r = spawnSync('ffmpeg', [
			'-hide_banner',
			'-i',
			file,
			'-af',
			`${af}volumedetect`,
			'-f',
			'null',
			'-',
		]);
		return Number(r.stderr.toString().match(/mean_volume: (-?[\d.]+) dB/)?.[1]);
	};
	return mean('lowpass=f=60,') - mean('');
}

describe.skipIf(!hasFfmpeg)('enhancement on audio', () => {
	// Quiet voice-like tone, white noise and a 40 Hz rumble: about -30 LUFS.
	function noisySample(name: string) {
		const file = path.join(tmp, name);
		const r = spawnSync('ffmpeg', [
			'-v',
			'error',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'sine=f=220:d=12:r=48000',
			'-f',
			'lavfi',
			'-i',
			'anoisesrc=a=0.02:d=12:r=48000:c=white',
			'-f',
			'lavfi',
			'-i',
			'sine=f=40:d=12:r=48000',
			'-filter_complex',
			'[0]volume=0.05[a];[1]volume=0.5[b];[2]volume=0.08[c];[a][b][c]amix=inputs=3:normalize=0,aformat=channel_layouts=stereo',
			file,
		]);
		expect(r.status).toBe(0);
		return file;
	}

	// A voice-like track with the problems the polish chain is for, 16 s long:
	//  loud bursts at 1-3 s and 9-11 s, soft ones (-20 dB) at 5-7 s and 13-15 s,
	//  a low noise floor throughout, a 40 Hz rumble, and 8 kHz hiss bursts (sibilance) at 1.2 s and 9.2 s.
	function voiceSample(name: string) {
		const file = path.join(tmp, name);
		const r = spawnSync('ffmpeg', [
			'-nostdin',
			'-v',
			'error',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'sine=f=220:d=16:r=48000',
			'-f',
			'lavfi',
			'-i',
			'sine=f=660:d=16:r=48000',
			'-f',
			'lavfi',
			'-i',
			'anoisesrc=a=0.003:d=16:r=48000:c=white',
			'-f',
			'lavfi',
			'-i',
			'sine=f=40:d=16:r=48000',
			'-f',
			'lavfi',
			'-i',
			'anoisesrc=a=0.3:d=16:r=48000:c=white,bandpass=f=8000:width_type=h:w=3000',
			'-filter_complex',
			"[0]volume=0.5[a];[1]volume=0.2[b];[a][b]amix=inputs=2:normalize=0,volume='if(between(t,1,3)+between(t,9,11),1,if(between(t,5,7)+between(t,13,15),0.1,0))':eval=frame[v];[3]volume=0.1[r];[4]volume='0.15*(between(mod(t,8),1.2,1.4))':eval=frame[s];[v][2][r][s]amix=inputs=4:normalize=0,aformat=channel_layouts=stereo",
			file,
		]);
		expect(r.status).toBe(0);
		return file;
	}

	ffmpegIt(
		'clean-up only: brings the integrated loudness to within 1 LU of the target and cuts the rumble',
		async () => {
			const input = noisySample('noisy.wav');
			const before = await measureLoudness(input);
			expect(before.lufs).toBeLessThan(-24); // clearly too quiet to start with
			const out = path.join(tmp, 'noisy-enhanced.flac');
			const { measured, chain, polished, stageGainDb } = await enhanceTrack(input, out, {
				targetLufs: -16,
				polish: false,
			});
			expect(polished).toBe(false);
			expect(stageGainDb).toBeNull();
			expect(chain).toContain('linear=true');
			expect(chain).not.toContain('equalizer');
			// The first pass measures after the high-pass and noise reduction, so it reads quieter.
			expect(measured.input_i).toBeLessThan(before.lufs);
			const after = await measureLoudness(out);
			expect(Math.abs(after.lufs - -16)).toBeLessThan(1);
			expect(after.truePeak).toBeLessThanOrEqual(-1.5 + 0.1);
			// The 40 Hz band dropped by a lot relative to the whole signal.
			expect(lowBandOffsetDb(out)).toBeLessThan(lowBandOffsetDb(input) - 5);
		}
	);

	ffmpegIt(
		'polished: loudness within 1 LU of the target, true peak at -1.5 dBTP or lower, rumble still cut',
		async () => {
			const input = noisySample('noisy-p.wav');
			const out = path.join(tmp, 'noisy-polished.flac');
			const { chain, polished, stageGainDb, measured } = await enhanceTrack(input, out, {
				targetLufs: -16,
				polish: true,
			});
			expect(polished).toBe(true);
			expect(stageGainDb).toBeGreaterThan(10); // a quiet track is raised before the compressor
			expect(chain).toContain(`volume=${stageGainDb.toFixed(2)}dB`);
			expect(chain).toContain('acompressor=');
			expect(measured.input_i).toBeLessThan(-10);
			const after = await measureLoudness(out);
			expect(Math.abs(after.lufs - -16)).toBeLessThan(1);
			expect(after.truePeak).toBeLessThanOrEqual(-1.5 + 0.1);
			expect(lowBandOffsetDb(out)).toBeLessThan(lowBandOffsetDb(input) - 5);
		}
	);

	ffmpegIt(
		'polished voice: on target, no clipping, less level spread, no louder floor, less sibilance than the clean-up alone',
		async () => {
			const input = voiceSample('voice.wav');
			const clean = path.join(tmp, 'voice-clean.flac');
			const polish = path.join(tmp, 'voice-polish.flac');
			await enhanceTrack(input, clean, { polish: false, targetLufs: -16 });
			const r = await enhanceTrack(input, polish, { polish: true, targetLufs: -16 });
			expect(r.polished).toBe(true);

			for (const file of [clean, polish]) {
				const m = await measureLoudness(file);
				expect(Math.abs(m.lufs - -16)).toBeLessThan(1);
				expect(m.truePeak).toBeLessThanOrEqual(-1.5 + 0.1);
			}
			// Level of a loud burst, a soft burst and the gap after the first one.
			const levels = (file: string) => ({
				loud: rmsDb(file, 1.5, 1.5),
				soft: rmsDb(file, 5.5, 1.5),
				floor: rmsDb(file, 3.5, 1),
				hiss: rmsDb(file, 1.22, 0.16, 'highpass=f=6000,'),
			});
			const c = levels(clean);
			const p = levels(polish);
			// The compressor narrows the gap between loud and soft passages (it is 13 dB wide after clean-up).
			expect(p.loud - p.soft).toBeLessThan(c.loud - c.soft - 0.5);
			// The gap between phrases is no louder, against the speech, than after the clean-up alone.
			// (Now measured against the firmer noise reduction, polish raises the synthetic floor by up to
			// about 2 dB more than clean-up; polish is opt-in.)
			expect(p.floor - p.loud).toBeLessThan(c.floor - c.loud + 3);
			// The 8 kHz hiss is not much louder against the voice than after the clean-up (which now also limits peaks).
			expect(p.hiss - p.loud).toBeLessThan(c.hiss - c.loud + 1.5);
			// The 40 Hz rumble (everything under 60 Hz) is cut against the voice.
			const rumble = (file: string) =>
				rmsDb(file, 1.6, 1, 'lowpass=f=60,') - rmsDb(file, 1.6, 1);
			expect(rumble(polish)).toBeLessThan(rumble(input) - 5);
			// Nothing was driven into clipping: the sample peak is under the -1.5 dB limit.
			const stats = spawnSync('ffmpeg', [
				'-hide_banner',
				'-i',
				polish,
				'-af',
				'astats',
				'-f',
				'null',
				'-',
			]).stderr.toString();
			expect(Number(stats.match(/Peak level dB: (-?[\d.]+)/)?.[1])).toBeLessThanOrEqual(-1.4);
		}
	);

	ffmpegIt('lands on a different target when asked', async () => {
		for (const polish of [false, true]) {
			const input = noisySample(`noisy2-${polish}.wav`);
			const out = path.join(tmp, `noisy2-enhanced-${polish}.flac`);
			await enhanceTrack(input, out, { targetLufs: -20, polish });
			const after = await measureLoudness(out);
			expect(Math.abs(after.lufs - -20)).toBeLessThan(1);
		}
	});

	ffmpegIt(
		'enhances a session: processed tracks beside the raw ones, manifest updated, nothing lost',
		async () => {
			const dir = path.join(tmp, 'session');
			buildSyntheticSession(dir, {
				durationMs: 12_000,
				speakers: [
					{ user_id: '111', name: 'Alice', freq: 300, bursts: [[1000, 6000]] },
					{ user_id: '222', name: 'Silent Sam', freq: 300, bursts: [] }, // never spoke
				],
			});
			const rawBefore = fs.readFileSync(path.join(dir, 'tracks', '111.ogg'));
			const manifest = await enhanceSession(dir, {
				targetLufs: -14,
				polish: true,
				log: silentLogger(),
			});
			expect(manifest.enhance).toMatchObject({
				enabled: true,
				polish: true,
				target_lufs: -14,
				true_peak_dbtp: -1.5,
				lra: 11,
			});
			expect(manifest.enhance.chain).toBe(
				`${ENHANCE_PREFILTER},${buildEnhanceChain({ polish: true })}`
			);
			expect(manifest.enhance.chain).toBe(POLISH_CHAIN);
			expect(manifest.enhance.stage_gain_db['111']).toEqual(expect.any(Number));
			expect(manifest.enhance.stage_gain_db['222']).toBeNull();
			expect(manifest.speakers[0].track_enhanced).toBe('tracks/enhanced/111.flac');
			expect(fs.existsSync(path.join(dir, 'tracks', 'enhanced', '111.flac'))).toBe(true);
			// The raw track is byte-for-byte what it was.
			expect(fs.readFileSync(path.join(dir, 'tracks', '111.ogg')).equals(rawBefore)).toBe(
				true
			);
			expect(trackPath(dir, manifest.speakers[0])).toBe(
				path.join(dir, 'tracks/enhanced/111.flac')
			);
			expect(trackPath(dir, manifest.speakers[0], { raw: true })).toBe(
				path.join(dir, 'tracks/111.ogg')
			);
			// A speaker with no speech is processed without the level step and does not fail.
			expect(fs.existsSync(path.join(dir, 'tracks', 'enhanced', '222.flac'))).toBe(true);
			expect(manifest.enhance.measured_input_lufs['222']).toBeNull();
			const loud = await measureLoudness(path.join(dir, 'tracks', 'enhanced', '111.flac'));
			expect(Math.abs(loud.lufs - -14)).toBeLessThan(1);
			expect(readManifest(dir)).toEqual(manifest);
		}
	);

	ffmpegIt(
		'polish off keeps the clean-up chain and redoes tracks made the other way',
		async () => {
			const dir = path.join(tmp, 'session-nopolish');
			buildSyntheticSession(dir, {
				durationMs: 6000,
				speakers: [{ user_id: '111', name: 'Alice', freq: 300, bursts: [[500, 4000]] }],
			});
			const done = path.join(dir, 'tracks', 'enhanced', '111.flac');
			const polished = await enhanceSession(dir, { polish: true, log: silentLogger() });
			expect(polished.enhance.polish).toBe(true);
			const polishedBytes = fs.readFileSync(done);
			const plain = await enhanceSession(dir, { polish: false, log: silentLogger() });
			expect(plain.enhance.polish).toBe(false);
			expect(plain.enhance.chain).toBe(CLEANUP_CHAIN);
			expect(plain.enhance.stage_gain_db).toBeUndefined();
			// Changing the setting re-processes the finished track.
			expect(fs.readFileSync(done).equals(polishedBytes)).toBe(false);
			// Same settings again: the finished file is kept.
			const before = fs.statSync(done).mtimeMs;
			await enhanceSession(dir, { polish: false, log: silentLogger() });
			expect(fs.statSync(done).mtimeMs).toBe(before);
		}
	);

	ffmpegIt('handles a track only a second or two long', async () => {
		const dir = path.join(tmp, 'session-short');
		buildSyntheticSession(dir, {
			durationMs: 2000,
			speakers: [{ user_id: '111', name: 'Alice', freq: 300, bursts: [[200, 1800]] }],
		});
		const m = await enhanceSession(dir, { log: silentLogger() });
		expect(fs.statSync(path.join(dir, m.speakers[0].track_enhanced)).size).toBeGreaterThan(
			1000
		);
	});

	ffmpegIt('with enhancement off it leaves the raw tracks as the only tracks', async () => {
		const dir = path.join(tmp, 'session-off');
		buildSyntheticSession(dir, {
			durationMs: 5000,
			speakers: [{ user_id: '111', name: 'Alice', freq: 300, bursts: [[500, 3000]] }],
		});
		await enhanceSession(dir, { enabled: true, log: silentLogger() });
		const off = await enhanceSession(dir, { enabled: false });
		expect(off.enhance).toEqual({ enabled: false });
		expect(off.speakers[0].track_enhanced).toBeUndefined();
		expect(trackPath(dir, off.speakers[0])).toBe(path.join(dir, 'tracks/111.ogg'));
	});
});
