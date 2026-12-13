import { spawn, spawnSync } from 'node:child_process';
import { AgentError, EXIT } from './errors.mjs';

const FFMPEG = process.env.SPACEBOT_RECORDER_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.SPACEBOT_RECORDER_FFPROBE || 'ffprobe';

/**
 * Run a program to completion. Rejects with the tail of stderr, which is where ffmpeg explains itself.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, input?: Buffer, signal?: AbortSignal, maxStdout?: number }} [opts]
 * @returns {Promise<{ stdout: Buffer, stderr: string }>}
 */
export function run(cmd, args, opts = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			stdio: ['pipe', 'pipe', 'pipe'],
			signal: opts.signal,
		});
		/** @type {Buffer[]} */
		const out = [];
		let outBytes = 0;
		let err = '';
		child.stdout.on('data', (/** @type {Buffer} */ d) => {
			outBytes += d.length;
			if (outBytes <= (opts.maxStdout ?? 512 * 1024 * 1024)) out.push(d);
		});
		child.stderr.on('data', (/** @type {Buffer} */ d) => {
			err = (err + d.toString()).slice(-4000);
		});
		child.on('error', (e) => {
			if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') {
				reject(
					new AgentError(`${cmd} was not found on this machine.`, {
						code: EXIT.MISSING_DEPENDENCY,
						hint: `Install ${cmd === FFPROBE ? 'ffmpeg (it ships ffprobe)' : cmd} and make sure it is on PATH.`,
					})
				);
			} else reject(e);
		});
		child.on('close', (code) => {
			if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
			else {
				reject(
					new AgentError(
						`${cmd} exited with code ${code}.\n${err.trim().split('\n').slice(-12).join('\n')}`,
						{
							code: EXIT.FAILURE,
						}
					)
				);
			}
		});
		child.stdin.on('error', () => {});
		child.stdin.end(opts.input);
	});
}

/** @param {string[]} args @param {{ cwd?: string }} [opts] */
export const ffmpeg = (args, opts) =>
	run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], opts);

/** Duration of a media file in seconds. @param {string} file */
export async function probeDuration(file) {
	const { stdout } = await run(FFPROBE, [
		'-v',
		'error',
		'-show_entries',
		'format=duration',
		'-of',
		'default=nw=1:nk=1',
		file,
	]);
	return Number(stdout.toString().trim());
}

/** Is ffmpeg installed? Returns its version line or null. */
export function ffmpegVersion() {
	const r = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' });
	if (r.error || r.status !== 0) return null;
	return r.stdout.split('\n')[0];
}

/** @type {Set<string> | null} */
let encoderCache = null;

/** Names of every encoder this ffmpeg has. */
export function listEncoders() {
	if (encoderCache) return encoderCache;
	const r = spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
	const names = new Set();
	for (const line of r.stdout?.split('\n') ?? []) {
		const m = /^\s*[VAS][A-Z.]{5}\s+(\S+)/.exec(line);
		if (m) names.add(m[1]);
	}
	encoderCache = names;
	return names;
}

/** Filters this ffmpeg has. */
export function listFilters() {
	const r = spawnSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8' });
	const names = new Set();
	for (const line of r.stdout?.split('\n') ?? []) {
		const m = /^\s*[TSC.]{2,3}\s+(\S+)\s+\S+->\S+/.exec(line);
		if (m) names.add(m[1]);
	}
	return names;
}

/** @type {boolean | null} */
let nvencWorks = null;

/** NVENC is listed in many builds that have no GPU: try one frame. */
export function nvencUsable() {
	if (nvencWorks !== null) return nvencWorks;
	if (!listEncoders().has('h264_nvenc')) return (nvencWorks = false);
	const r = spawnSync(
		FFMPEG,
		[
			'-hide_banner',
			'-loglevel',
			'error',
			'-f',
			'lavfi',
			'-i',
			'color=c=black:s=256x256:d=0.1',
			'-frames:v',
			'1',
			'-c:v',
			'h264_nvenc',
			'-f',
			'null',
			'-',
		],
		{ encoding: 'utf8' }
	);
	return (nvencWorks = r.status === 0);
}

/**
 * Pick the H.264 encoder: `auto` takes NVENC when a GPU answers, else libx264.
 * @param {'auto' | 'libx264' | 'h264_nvenc'} preference
 */
export function pickEncoder(preference) {
	if (preference === 'libx264' || preference === 'h264_nvenc') {
		if (!listEncoders().has(preference)) {
			throw new AgentError(`This ffmpeg has no ${preference} encoder.`, {
				code: EXIT.MISSING_DEPENDENCY,
				hint: 'Set render.encoder to auto or libx264, or install an ffmpeg build that includes it.',
			});
		}
		return preference;
	}
	if (nvencUsable()) return 'h264_nvenc';
	if (!listEncoders().has('libx264')) {
		throw new AgentError('This ffmpeg has no libx264 encoder and no usable NVENC.', {
			code: EXIT.MISSING_DEPENDENCY,
			hint: 'Install a full ffmpeg build (the distribution package, not a minimal one).',
		});
	}
	return 'libx264';
}

export { FFMPEG, FFPROBE };
