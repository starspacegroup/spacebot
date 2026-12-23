import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { EXIT } from './errors.mjs';
import { ffmpegVersion, listEncoders, listFilters, nvencUsable } from './ffmpeg.mjs';
import { resolveFontFile, loadTemplate } from './template.mjs';

const require = createRequire(import.meta.url);

/** @typedef {{ name: string, status: 'ok' | 'warn' | 'fail', detail: string, code?: number }} Check */

/**
 * Check this machine is ready. It never prints a token, and it never calls the poll
 * endpoint with the token: that would act as a heartbeat and take jobs. Reachability is
 * tested without credentials; a 401 is the expected, healthy answer.
 *
 * @param {{ config: import('./config.mjs').AgentConfig, env?: NodeJS.ProcessEnv, fetch?: typeof fetch }} opts
 * @returns {Promise<Check[]>}
 */
export async function runDoctor({ config, env = process.env, fetch: doFetch = globalThis.fetch }) {
	/** @type {Check[]} */
	const checks = [];
	const add = (/** @type {Check} */ c) => checks.push(c);

	const major = Number(process.versions.node.split('.')[0]);
	add(
		major >= 22
			? {
					name: 'Node.js',
					status: 'ok',
					detail: `${process.versions.node} (22 or newer needed)`,
				}
			: {
					name: 'Node.js',
					status: 'fail',
					detail: `${process.versions.node}; version 22 or newer is required`,
					code: EXIT.MISSING_DEPENDENCY,
				}
	);

	const version = ffmpegVersion();
	if (!version) {
		add({
			name: 'ffmpeg',
			status: 'fail',
			detail: 'not found on PATH. Install ffmpeg (7 or newer is best) from your package manager.',
			code: EXIT.MISSING_DEPENDENCY,
		});
	} else {
		add({ name: 'ffmpeg', status: 'ok', detail: version });
		const encoders = listEncoders();
		const filters = listFilters();
		const needEnc = ['libx264', 'aac', 'libmp3lame', 'libopus', 'flac'].filter(
			(e) => !encoders.has(e)
		);
		add(
			needEnc.length
				? {
						name: 'ffmpeg encoders',
						status: 'fail',
						detail: `missing: ${needEnc.join(', ')}. Use a full ffmpeg build.`,
						code: EXIT.MISSING_DEPENDENCY,
					}
				: {
						name: 'ffmpeg encoders',
						status: 'ok',
						detail: 'libx264, aac, libmp3lame, libopus, flac',
					}
		);
		const needFilters = [
			'ass',
			'drawtext',
			'showwaves',
			'overlay',
			'loudnorm',
			'afftdn',
			'highpass',
			'amix',
			'colorchannelmixer',
			'lutrgb',
		].filter((f) => !filters.has(f));
		add(
			needFilters.length
				? {
						name: 'ffmpeg filters',
						status: 'fail',
						detail: `missing: ${needFilters.join(', ')} (libass, freetype and the audio filters are needed)`,
						code: EXIT.MISSING_DEPENDENCY,
					}
				: {
						name: 'ffmpeg filters',
						status: 'ok',
						detail: 'ass, drawtext, showwaves, overlay, loudnorm, afftdn ...',
					}
		);
		add(
			nvencUsable()
				? {
						name: 'GPU encoder',
						status: 'ok',
						detail: 'h264_nvenc works; render.encoder "auto" will use it',
					}
				: {
						name: 'GPU encoder',
						status: 'warn',
						detail: 'no working h264_nvenc; renders use libx264 on the CPU (slower, fine)',
					}
		);
	}

	const font = resolveFontFile(loadTemplate(config.render.template));
	add(
		font
			? { name: 'font', status: 'ok', detail: font }
			: {
					name: 'font',
					status: 'fail',
					detail: 'no TrueType font found for video text. Install DejaVu or Liberation Sans, or set font_file in the template.',
					code: EXIT.MISSING_DEPENDENCY,
				}
	);

	for (const mod of [
		'discord.js',
		'@discordjs/voice',
		'@snazzah/davey',
		'libsodium-wrappers',
		'opusscript',
	]) {
		try {
			require.resolve(mod);
			add({ name: `package ${mod}`, status: 'ok', detail: 'installed' });
		} catch {
			add({
				name: `package ${mod}`,
				status: 'fail',
				detail: 'not installed. Run `npm install` in the recorder-agent folder.',
				code: EXIT.MISSING_DEPENDENCY,
			});
		}
	}

	const wantsLocal =
		config.transcribe.provider === 'local' || config.transcribe.provider === 'auto';
	const python =
		env.SPACEBOT_RECORDER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
	const py = spawnSync(python, ['-c', 'import faster_whisper'], { encoding: 'utf8' });
	add(
		py.status === 0
			? {
					name: 'faster-whisper',
					status: 'ok',
					detail: 'importable (local transcription is available)',
				}
			: {
					name: 'faster-whisper',
					status: wantsLocal ? 'warn' : 'ok',
					detail: py.error
						? `${python} not found; install Python 3 and run: pip install faster-whisper`
						: 'not installed. For local transcription run: pip install faster-whisper',
				}
	);

	for (const [label, name] of [
		['agent token', config.agent_token_env],
		['bot token', config.bot_token_env],
	]) {
		add(
			env[name]?.trim()
				? { name: label, status: 'ok', detail: `${name} is set (value not shown)` }
				: {
						name: label,
						status: 'fail',
						detail: `environment variable ${name} is not set`,
						code: EXIT.USAGE,
					}
		);
	}

	try {
		const res = await doFetch(`${config.server_url}/api/recorder/agent/poll`, {
			signal: AbortSignal.timeout(8000),
		});
		add(
			res.status === 401 || res.status === 403
				? {
						name: 'server',
						status: 'ok',
						detail: `${config.server_url} is reachable (it asks for a token, as expected)`,
					}
				: res.status === 404
					? {
							name: 'server',
							status: 'warn',
							detail: `${config.server_url} answered 404: this server has no recorder-agent endpoints (wrong server_url, or not deployed yet)`,
						}
					: res.status < 500
						? {
								name: 'server',
								status: 'ok',
								detail: `${config.server_url} answered ${res.status}`,
							}
						: {
								name: 'server',
								status: 'fail',
								detail: `${config.server_url} answered ${res.status}; the server may be down`,
								code: EXIT.SERVER,
							}
		);
	} catch (err) {
		add({
			name: 'server',
			status: 'fail',
			detail: `cannot reach ${config.server_url}: ${err instanceof Error ? err.message : err}`,
			code: EXIT.SERVER,
		});
	}

	add(
		fs.existsSync(config.output_dir)
			? { name: 'output folder', status: 'ok', detail: config.output_dir }
			: {
					name: 'output folder',
					status: 'ok',
					detail: `${config.output_dir} (will be created)`,
				}
	);
	return checks;
}
