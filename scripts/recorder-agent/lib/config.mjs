import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { AgentError, EXIT } from './errors.mjs';
import { resolveEnhanceOptions } from './enhance.mjs';

export const DEFAULT_SERVER_URL = 'https://spacebot.starspace.group';

export function defaultConfigPath(env = process.env) {
	if (env.SPACEBOT_RECORDER_CONFIG) return env.SPACEBOT_RECORDER_CONFIG;
	const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	return path.join(base, 'spacebot-recorder', 'config.yaml');
}

/** The keys a config file may never hold: the tokens live in the environment only. */
const FORBIDDEN_KEYS = ['agent_token', 'bot_token', 'token', 'discord_token'];

export const ENCODERS = ['auto', 'libx264', 'h264_nvenc'];
export const PROVIDERS = ['auto', 'none', 'local', 'spacebot'];
export const SOURCES = ['auto', 'enhanced', 'raw'];
export const OUTPUTS = ['video16x9', 'video9x16', 'audio'];

/** @returns {ReturnType<typeof defaults>} */
export function defaults() {
	return {
		server_url: DEFAULT_SERVER_URL,
		agent_token_env: 'SPACEBOT_AGENT_TOKEN',
		bot_token_env: 'DISCORD_BOT_TOKEN',
		output_dir: path.join(os.homedir(), 'spacebot-recordings'),
		transcribe: {
			// auto: follow the dashboard's choice between none and local. The audio is only
			// ever sent to SpaceBot when this says `spacebot`, never because a job asked for it.
			provider: 'auto',
			language: 'en',
			/** @type {string | undefined} */
			command: undefined,
			// auto: large-v3 on a working NVIDIA GPU, else cpu_model on the CPU.
			/** @type {string | undefined} */
			model: 'auto',
			/** Model for `model: auto` without a GPU (small, medium ...). */
			/** @type {string | undefined} */
			cpu_model: undefined,
			/** Names and terms to spell right, on top of the speakers' names and the session title. */
			/** @type {string[] | string | false} */
			vocabulary: [],
			// Which audio is transcribed: auto, enhanced (the cleaned track) or raw.
			source: 'auto',
		},
		render: {
			encoder: 'auto',
			template: 'default',
			outputs: [...OUTPUTS],
			/** @type {number | undefined} */
			segment_seconds: undefined,
			/** @type {number | undefined} */
			concurrency: undefined,
		},
		// Voice clean-up of each speaker's track (high-pass, noise reduction, loudness). The raw track is always kept.
		enhance: true,
		// Extra polish on top of the clean-up: vocal EQ, de-esser, gentle compression, limiter. Off by default (the plain clean-up sounded better to David); true turns it on.
		polish: false,
		target_lufs: -14,
		// Uploading the videos a host approved on the dashboard (see docs/recorder-agent.md, "YouTube").
		youtube: {
			enabled: true,
			/** Size of each piece sent to YouTube, in MiB (rounded to a multiple of 256 KiB). */
			chunk_mb: 8,
		},
		// keep: never delete recordings. server: delete sessions older than the job's retention_days.
		retention: 'keep',
		empty_stop_minutes: 10,
	};
}

/**
 * Merge a parsed config over the defaults and validate it.
 * @param {unknown} raw
 */
export function normalizeConfig(raw) {
	const base = defaults();
	if (raw == null) return base;
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		throw new AgentError('The config file must be a YAML mapping.', { code: EXIT.USAGE });
	}
	const r = /** @type {Record<string, any>} */ (raw);
	for (const key of FORBIDDEN_KEYS) {
		if (key in r) {
			throw new AgentError(
				`The config file must not hold a token (found "${key}"). Put the token in an environment variable and name the variable with agent_token_env / bot_token_env.`,
				{ code: EXIT.USAGE }
			);
		}
	}
	const cfg = {
		...base,
		...pick(r, [
			'server_url',
			'agent_token_env',
			'bot_token_env',
			'output_dir',
			'retention',
			'enhance',
			'polish',
			'target_lufs',
		]),
		transcribe: { ...base.transcribe, ...(isObj(r.transcribe) ? r.transcribe : {}) },
		render: { ...base.render, ...(isObj(r.render) ? r.render : {}) },
		youtube: { ...base.youtube, ...(isObj(r.youtube) ? r.youtube : {}) },
	};
	if (r.empty_stop_minutes != null) cfg.empty_stop_minutes = Number(r.empty_stop_minutes);
	cfg.server_url = String(cfg.server_url).replace(/\/+$/, '');
	cfg.output_dir = expandHome(String(cfg.output_dir));
	if (!/^https?:\/\//.test(cfg.server_url)) {
		throw new AgentError(`server_url must start with https:// (got "${cfg.server_url}").`, {
			code: EXIT.USAGE,
		});
	}
	for (const name of [cfg.agent_token_env, cfg.bot_token_env]) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name))) {
			throw new AgentError(
				`"${name}" is not an environment variable name. agent_token_env and bot_token_env hold the NAME of a variable, not the token.`,
				{ code: EXIT.USAGE }
			);
		}
	}
	if (!PROVIDERS.includes(cfg.transcribe.provider)) {
		throw new AgentError(
			`transcribe.provider must be one of ${PROVIDERS.join(', ')} (got "${cfg.transcribe.provider}").`,
			{ code: EXIT.USAGE }
		);
	}
	if (!SOURCES.includes(cfg.transcribe.source)) {
		throw new AgentError(
			`transcribe.source must be one of ${SOURCES.join(', ')} (got "${cfg.transcribe.source}").`,
			{ code: EXIT.USAGE }
		);
	}
	if (
		cfg.transcribe.vocabulary !== false &&
		typeof cfg.transcribe.vocabulary !== 'string' &&
		!(
			Array.isArray(cfg.transcribe.vocabulary) &&
			cfg.transcribe.vocabulary.every((/** @type {unknown} */ t) => typeof t === 'string')
		)
	) {
		throw new AgentError(
			'transcribe.vocabulary must be a list of words, a comma-separated string, or false.',
			{
				code: EXIT.USAGE,
			}
		);
	}
	if (!ENCODERS.includes(cfg.render.encoder)) {
		throw new AgentError(
			`render.encoder must be one of ${ENCODERS.join(', ')} (got "${cfg.render.encoder}").`,
			{ code: EXIT.USAGE }
		);
	}
	resolveEnhanceOptions({ config: cfg });
	cfg.youtube.enabled = cfg.youtube.enabled !== false;
	if (!(Number(cfg.youtube.chunk_mb) >= 0.25 && Number(cfg.youtube.chunk_mb) <= 256)) {
		throw new AgentError('youtube.chunk_mb must be a number from 0.25 to 256.', {
			code: EXIT.USAGE,
		});
	}
	if (!['keep', 'server'].includes(cfg.retention)) {
		throw new AgentError('retention must be "keep" or "server".', { code: EXIT.USAGE });
	}
	return cfg;
}

/** @typedef {ReturnType<typeof defaults>} AgentConfig */

/**
 * @param {string} [file]
 * @param {{ env?: NodeJS.ProcessEnv, optional?: boolean }} [options]
 * @returns {AgentConfig}
 */
export function loadConfig(file, { env = process.env, optional = false } = {}) {
	const target = file ?? defaultConfigPath(env);
	let text;
	try {
		text = fs.readFileSync(target, 'utf8');
	} catch (err) {
		if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
			if (optional) return applyEnv(defaults(), env);
			throw new AgentError(`No config file at ${target}.`, {
				code: EXIT.USAGE,
				hint: 'Run `spacebot-recorder init --server-url <url>` to create one.',
			});
		}
		throw err;
	}
	let parsed;
	try {
		parsed = YAML.parse(text);
	} catch (err) {
		throw new AgentError(`${target} is not valid YAML: ${/** @type {Error} */ (err).message}`, {
			code: EXIT.USAGE,
		});
	}
	return applyEnv(normalizeConfig(parsed), env);
}

/**
 * Environment overrides, so a container or a service unit needs no file edits.
 * @param {AgentConfig} cfg
 * @param {NodeJS.ProcessEnv} env
 */
function applyEnv(cfg, env) {
	if (env.SPACEBOT_SERVER_URL) cfg.server_url = env.SPACEBOT_SERVER_URL.replace(/\/+$/, '');
	if (env.SPACEBOT_RECORDER_OUTPUT_DIR)
		cfg.output_dir = expandHome(env.SPACEBOT_RECORDER_OUTPUT_DIR);
	return cfg;
}

/**
 * Write a config file from options. Tokens are never accepted here.
 * @param {string} file
 * @param {Record<string, any>} overrides
 * @param {{ force?: boolean }} [options]
 */
export function writeConfig(file, overrides, { force = false } = {}) {
	if (fs.existsSync(file) && !force) {
		throw new AgentError(`${file} already exists.`, {
			code: EXIT.USAGE,
			hint: 'Pass --force to overwrite it.',
		});
	}
	const cfg = normalizeConfig(overrides);
	const out = {
		server_url: cfg.server_url,
		agent_token_env: cfg.agent_token_env,
		bot_token_env: cfg.bot_token_env,
		output_dir: cfg.output_dir,
		transcribe: stripUndefined(cfg.transcribe),
		render: stripUndefined(cfg.render),
		enhance: cfg.enhance,
		polish: cfg.polish,
		target_lufs: cfg.target_lufs,
		retention: cfg.retention,
		empty_stop_minutes: cfg.empty_stop_minutes,
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const header =
		'# SpaceBot recorder agent. Tokens are read from the environment variables named below;\n# never put a token in this file.\n';
	fs.writeFileSync(file, header + YAML.stringify(out), { mode: 0o600 });
	return cfg;
}

/** @param {Record<string, any>} o */
function stripUndefined(o) {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** @param {any} v */
function isObj(v) {
	return v != null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {Record<string, any>} o
 * @param {string[]} keys
 */
function pick(o, keys) {
	return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

/** @param {string} p */
export function expandHome(p) {
	return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Read a token from the environment variable the config names.
 * @param {string} envName
 * @param {string} what
 * @param {NodeJS.ProcessEnv} [env]
 */
export function readToken(envName, what, env = process.env) {
	const value = env[envName];
	if (!value || !value.trim()) {
		throw new AgentError(
			`The ${what} is missing: environment variable ${envName} is not set.`,
			{
				code: EXIT.USAGE,
				hint: `Export it before starting: export ${envName}=...  (the value is never stored or printed).`,
			}
		);
	}
	return value.trim();
}
