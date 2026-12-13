/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	ENHANCE_DEFAULTS,
	ENHANCE_PREFILTER,
	buildEnhanceChain,
	buildMeasureChain,
	parseLoudnorm,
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
	it('is a high-pass at 80 Hz, gentle noise reduction, then loudnorm to -16 LUFS / -1.5 dBTP / LRA 11', () => {
		expect(buildEnhanceChain()).toBe(
			'highpass=f=80,afftdn=nr=11:nf=-50,loudnorm=I=-16:TP=-1.5:LRA=11'
		);
	});

	it('follows the target and, given a first-pass measurement, runs loudnorm in linear two-pass mode', () => {
		const chain = buildEnhanceChain({
			targetLufs: -18,
			measured: {
				input_i: -31.2,
				input_tp: -6.1,
				input_lra: 4.5,
				input_thresh: -41.7,
				target_offset: 0.3,
			},
		});
		expect(chain).toBe(
			'highpass=f=80,afftdn=nr=11:nf=-50,loudnorm=I=-18:TP=-1.5:LRA=11:measured_I=-31.2:measured_TP=-6.1:measured_LRA=4.5:measured_thresh=-41.7:offset=0.3:linear=true'
		);
	});

	it('the measuring pass uses the same filters and asks for JSON', () => {
		expect(buildMeasureChain(-16)).toBe(`${buildEnhanceChain()}:print_format=json`);
	});

	it('keeps noise reduction low so voices stay natural', () => {
		expect(ENHANCE_DEFAULTS.noiseReductionDb).toBeGreaterThanOrEqual(10);
		expect(ENHANCE_DEFAULTS.noiseReductionDb).toBeLessThanOrEqual(12);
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
	it('is on at -16 LUFS by default', () => {
		expect(resolveEnhanceOptions()).toEqual({ enabled: true, targetLufs: -16 });
	});
	it('takes the job setting over the config, and a flag over both', () => {
		const config = { enhance: true, target_lufs: -18 };
		expect(resolveEnhanceOptions({ config })).toEqual({ enabled: true, targetLufs: -18 });
		expect(
			resolveEnhanceOptions({ config, job: { enhance: false, target_lufs: -14 } })
		).toEqual({ enabled: false, targetLufs: -14 });
		expect(
			resolveEnhanceOptions({
				config,
				job: { enhance: false },
				flags: { enhance: true, targetLufs: -20 },
			})
		).toEqual({
			enabled: true,
			targetLufs: -20,
		});
	});
	it('treats a null job value as not set', () => {
		expect(resolveEnhanceOptions({ job: { enhance: null, target_lufs: null } })).toEqual({
			enabled: true,
			targetLufs: -16,
		});
	});
	it('rejects a non-boolean enhance and a target outside -30..-5', () => {
		expect(() => resolveEnhanceOptions({ job: { enhance: 'yes' } })).toThrow(/true or false/);
		expect(() => resolveEnhanceOptions({ job: { target_lufs: -3 } })).toThrow(
			/between -30 and -5/
		);
		expect(() => resolveEnhanceOptions({ job: { target_lufs: 'loud' } })).toThrow(
			/between -30 and -5/
		);
	});
});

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

	ffmpegIt(
		'brings the integrated loudness to within 1 LU of the target and cuts the rumble',
		async () => {
			const input = noisySample('noisy.wav');
			const before = await measureLoudness(input);
			expect(before.lufs).toBeLessThan(-24); // clearly too quiet to start with
			const out = path.join(tmp, 'noisy-enhanced.flac');
			const { measured, chain } = await enhanceTrack(input, out, { targetLufs: -16 });
			expect(chain).toContain('linear=true');
			// The first pass measures after the high-pass and noise reduction, so it reads quieter.
			expect(measured.input_i).toBeLessThan(before.lufs);
			const after = await measureLoudness(out);
			expect(Math.abs(after.lufs - -16)).toBeLessThan(1);
			expect(after.truePeak).toBeLessThanOrEqual(-1.5 + 0.1);
			// The 40 Hz band dropped by a lot relative to the whole signal.
			expect(lowBandOffsetDb(out)).toBeLessThan(lowBandOffsetDb(input) - 5);
		}
	);

	ffmpegIt('lands on a different target when asked', async () => {
		const input = noisySample('noisy2.wav');
		const out = path.join(tmp, 'noisy2-enhanced.flac');
		await enhanceTrack(input, out, { targetLufs: -20 });
		const after = await measureLoudness(out);
		expect(Math.abs(after.lufs - -20)).toBeLessThan(1);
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
			const manifest = await enhanceSession(dir, { targetLufs: -16, log: silentLogger() });
			expect(manifest.enhance).toMatchObject({
				enabled: true,
				target_lufs: -16,
				true_peak_dbtp: -1.5,
				lra: 11,
			});
			expect(manifest.enhance.chain).toBe(`${ENHANCE_PREFILTER},${buildEnhanceChain()}`);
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
			expect(Math.abs(loud.lufs - -16)).toBeLessThan(1);
			expect(readManifest(dir)).toEqual(manifest);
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
