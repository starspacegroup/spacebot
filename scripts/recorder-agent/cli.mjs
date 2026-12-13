#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	loadConfig,
	writeConfig,
	defaultConfigPath,
	readToken,
	expandHome,
} from './lib/config.mjs';
import { AgentError, EXIT } from './lib/errors.mjs';
import { createRedactor } from './lib/redact.mjs';
import { createLogger } from './lib/log.mjs';
import { ServerClient, NullClient } from './lib/client.mjs';
import { SessionRecorder, readManifest } from './lib/session.mjs';
import { AgentRunner } from './lib/runner.mjs';
import { runPipeline } from './lib/pipeline.mjs';
import { transcribeSession } from './lib/transcribe.mjs';
import { renderSession } from './lib/render.mjs';
import { enhanceSession, resolveEnhanceOptions } from './lib/enhance.mjs';
import { runDoctor } from './lib/doctor.mjs';
import { DiscordVoiceSource } from './lib/discord-voice.mjs';
import { lookupProfile } from './lib/profile.mjs';
import { YoutubeUploader, VIDEO_FILES } from './lib/youtube-runner.mjs';

const VERSION = '0.1.0';

const USAGE = `spacebot-recorder ${VERSION}

Usage: spacebot-recorder <command> [options]

Commands:
  init                       Write the config file (flags or environment; never a token)
  run                        Run the agent: poll SpaceBot, record, process
  record <guild> <channel>   Record by hand without a server (--roster is required)
  enhance <session-dir>      Clean up each speaker's track (high-pass, noise, loudness; --polish adds EQ and compression)
  transcribe <session-dir>   Transcribe tracks and write transcript and captions
  render <session-dir>       Render the videos and the audio mix
  upload <session-dir>       Upload the videos a host approved to YouTube
  status                     List recorded sessions and queued reports
  doctor                     Check ffmpeg, Python, packages, tokens and the server

Common options:
  --config <file>   Config file (default ~/.config/spacebot-recorder/config.yaml)
  --help, --version

Tokens are read only from the environment variables named in the config:
SPACEBOT_AGENT_TOKEN and DISCORD_BOT_TOKEN by default. Run a command with --help for its options.
`;

const COMMAND_HELP = {
	init: `spacebot-recorder init [--server-url URL] [--agent-token-env NAME] [--bot-token-env NAME]
  [--output-dir DIR] [--transcribe-provider auto|none|local|spacebot] [--language en]
  [--transcribe-model small] [--transcribe-command "..."] [--encoder auto|libx264|h264_nvenc]
  [--template default] [--no-enhance] [--target-lufs -14] [--force] [--config FILE]
Environment fallbacks: SPACEBOT_SERVER_URL, SPACEBOT_RECORDER_OUTPUT_DIR.`,
	run: 'spacebot-recorder run [--config FILE]\nPolls every 5 s while recording and every 15 s when idle. Ctrl+C stops recordings cleanly.',
	record: `spacebot-recorder record <guild-id> <channel-id> --roster <id[:name],...> [--seconds N] [--title T] [--pipeline] [--no-enhance]
Records only the people in --roster. Without --seconds it records until Ctrl+C.`,
	enhance:
		'spacebot-recorder enhance <session-dir> [--no-enhance] [--polish] [--target-lufs -14] [--force]',
	transcribe:
		'spacebot-recorder transcribe <session-dir> [--provider none|local|spacebot] [--language en] [--model auto] [--cpu-model small] [--vocabulary "Name, Term"] [--source auto|enhanced|raw] [--command "..."] [--force]',
	render: 'spacebot-recorder render <session-dir> [--template NAME] [--brand FILE-OR-DIR | --no-brand] [--encoder auto|libx264|h264_nvenc] [--outputs video16x9,video9x16,audio] [--segment-seconds 300] [--concurrency 1] [--force] [--keep-work]',
	upload: `spacebot-recorder upload <session-dir> [--output video16x9|video9x16] [--dry-run]
Uploads only what a host approved on the SpaceBot dashboard (Release Rooms, YouTube). --dry-run lists what
would go and sends nothing. The agent does this by itself while it runs; this is for a manual run.`,
	status: 'spacebot-recorder status [--json]',
	doctor: 'spacebot-recorder doctor',
};

/**
 * @typedef {{
 *   env?: NodeJS.ProcessEnv,
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   voiceFactory?: (o: { guildId: string, channelId: string, botToken: string, log: any }) => any,
 *   signal?: AbortSignal,
 *   fetch?: typeof fetch,
 * }} Context
 */

/**
 * Run the CLI. Returns the exit code; never calls process.exit, so tests can call it.
 * @param {string[]} argv
 * @param {Context} [ctx]
 */
export async function main(argv, ctx = {}) {
	const env = ctx.env ?? process.env;
	const out = ctx.stdout ?? ((/** @type {string} */ t) => process.stdout.write(t));
	const errOut = ctx.stderr ?? ((/** @type {string} */ t) => process.stderr.write(t));
	// Tokens are masked in everything we print, including error messages.
	const redact = createRedactor([env.SPACEBOT_AGENT_TOKEN, env.DISCORD_BOT_TOKEN]);
	try {
		const [command, ...rest] = argv;
		if (!command || command === '--help' || command === '-h' || command === 'help') {
			out(USAGE);
			return command ? EXIT.OK : EXIT.USAGE;
		}
		if (command === '--version' || command === '-v') {
			out(`${VERSION}\n`);
			return EXIT.OK;
		}
		const handler = /** @type {Record<string, any>} */ (COMMANDS)[command];
		if (!handler) {
			throw new AgentError(`Unknown command "${command}".`, {
				code: EXIT.USAGE,
				hint: 'Run `spacebot-recorder --help` to see the commands.',
			});
		}
		if (rest.includes('--help') || rest.includes('-h')) {
			out(`${/** @type {Record<string, string>} */ (COMMAND_HELP)[command]}\n`);
			return EXIT.OK;
		}
		return (await handler(rest, { ...ctx, env, out, redact })) ?? EXIT.OK;
	} catch (err) {
		const e = err instanceof AgentError ? err : null;
		const message = redact(err instanceof Error ? err.message : String(err));
		errOut(`error: ${message}\n`);
		if (e?.hint) errOut(`hint: ${redact(e.hint)}\n`);
		if (!e && process.env.SPACEBOT_RECORDER_DEBUG) errOut(`${redact(err)}\n`);
		return e?.exitCode ?? EXIT.FAILURE;
	}
}

/**
 * @param {string[]} args
 * @param {Record<string, any>} options
 * @param {{ positionals?: number }} [opts]
 */
function parse(args, options, { positionals = 0 } = {}) {
	// parseArgs reads "-18" as a flag; glue a negative number to the option before it.
	args = args.reduce((/** @type {string[]} */ acc, a) => {
		const prev = acc[acc.length - 1];
		if (/^-\d+(\.\d+)?$/.test(a) && prev?.startsWith('--') && !prev.includes('='))
			acc[acc.length - 1] = `${prev}=${a}`;
		else acc.push(a);
		return acc;
	}, []);
	try {
		const { values, positionals: pos } = parseArgs({
			args,
			options: { config: { type: 'string' }, ...options },
			allowPositionals: true,
			strict: true,
		});
		if (pos.length < positionals) {
			throw new AgentError(`Missing argument${positionals - pos.length > 1 ? 's' : ''}.`, {
				code: EXIT.USAGE,
			});
		}
		if (pos.length > positionals) {
			throw new AgentError(`Unexpected argument "${pos[positionals]}".`, {
				code: EXIT.USAGE,
			});
		}
		return { values: /** @type {Record<string, any>} */ (values), pos };
	} catch (err) {
		if (err instanceof AgentError) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		const hint = /token/i.test(msg)
			? 'Tokens are never accepted as flags. Set them in the environment variables named in the config.'
			: 'Run the command with --help to see its options.';
		throw new AgentError(msg.replace(/\.$/, '') + '.', { code: EXIT.USAGE, hint });
	}
}

/** @param {Record<string, any>} values @param {NodeJS.ProcessEnv} env */
function loadCfg(values, env) {
	const file = values.config ? expandHome(values.config) : undefined;
	if (file && !fs.existsSync(file)) {
		throw new AgentError(`No config file at ${file}.`, {
			code: EXIT.USAGE,
			hint: 'Run `spacebot-recorder init`, or leave out --config to use the defaults.',
		});
	}
	return loadConfig(file, { env, optional: true });
}

/** @param {any} cfg @param {NodeJS.ProcessEnv} env @param {ReturnType<typeof createRedactor>} redact */
function makeLogger(cfg, env, redact) {
	redact.add(env[cfg.agent_token_env]);
	redact.add(env[cfg.bot_token_env]);
	return createLogger({
		redact,
		level: env.SPACEBOT_RECORDER_DEBUG ? 'debug' : 'info',
		write: (line) => process.stderr.write(`${line}\n`),
	});
}

/** @param {any} cfg @param {NodeJS.ProcessEnv} env @param {any} log */
function makeClient(cfg, env, log) {
	const token = readToken(cfg.agent_token_env, 'SpaceBot agent token', env);
	return new ServerClient({
		baseUrl: cfg.server_url,
		token,
		queuePath: path.join(cfg.output_dir, '.queue', 'queue.jsonl'),
		log,
	});
}

/** @param {string} dir */
function sessionDir(dir) {
	const resolved = path.resolve(expandHome(dir));
	if (!fs.existsSync(path.join(resolved, 'manifest.json'))) {
		throw new AgentError(`${resolved} is not a session folder (no manifest.json).`, {
			code: EXIT.USAGE,
			hint: 'Pass a folder named session-<id> from your output directory.',
		});
	}
	return resolved;
}

/** @param {Record<string, any>} values @param {string} key */
function numberFlag(values, key) {
	if (values[key] === undefined) return undefined;
	const n = Number(values[key]);
	if (!Number.isFinite(n))
		throw new AgentError(`--${key} needs a number (got "${values[key]}").`, {
			code: EXIT.USAGE,
		});
	return n;
}

/** @type {Record<string, (args: string[], ctx: any) => Promise<number | void>>} */
const COMMANDS = {
	async init(args, { env, out }) {
		const { values } = parse(args, {
			'server-url': { type: 'string' },
			'agent-token-env': { type: 'string' },
			'bot-token-env': { type: 'string' },
			'output-dir': { type: 'string' },
			'transcribe-provider': { type: 'string' },
			'transcribe-model': { type: 'string' },
			'transcribe-command': { type: 'string' },
			language: { type: 'string' },
			encoder: { type: 'string' },
			template: { type: 'string' },
			'no-enhance': { type: 'boolean' },
			'target-lufs': { type: 'string' },
			force: { type: 'boolean' },
		});
		const raw = {
			server_url: values['server-url'] ?? env.SPACEBOT_SERVER_URL,
			agent_token_env: values['agent-token-env'],
			bot_token_env: values['bot-token-env'],
			output_dir: values['output-dir'] ?? env.SPACEBOT_RECORDER_OUTPUT_DIR,
			enhance: values['no-enhance'] ? false : undefined,
			target_lufs: numberFlag(values, 'target-lufs'),
			transcribe: {
				provider: values['transcribe-provider'],
				language: values.language,
				model: values['transcribe-model'],
				command: values['transcribe-command'],
			},
			render: { encoder: values.encoder, template: values.template },
		};
		const clean = (/** @type {any} */ o) =>
			Object.fromEntries(
				Object.entries(o)
					.filter(([, v]) => v !== undefined)
					.map(([k, v]) => [k, v && typeof v === 'object' ? clean(v) : v])
			);
		const file = values.config ? expandHome(values.config) : defaultConfigPath(env);
		const cfg = writeConfig(file, clean(raw), { force: values.force });
		out(
			`Wrote ${file}\n\nNext:\n  export ${cfg.agent_token_env}=<your agent token from the SpaceBot dashboard>\n  export ${cfg.bot_token_env}=<your own Discord bot token>\n  spacebot-recorder doctor\n  spacebot-recorder run\n`
		);
	},

	async run(args, ctx) {
		const { values } = parse(args, {});
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		const client = makeClient(cfg, ctx.env, log);
		const botToken = readToken(cfg.bot_token_env, 'Discord bot token', ctx.env);
		const voiceFactory =
			ctx.voiceFactory ??
			((/** @type {any} */ o) =>
				new DiscordVoiceSource({ botToken, guildId: o.guildId, log }));
		const runner = new AgentRunner({
			config: cfg,
			client,
			log,
			voiceFactory: (o) => voiceFactory({ ...o, botToken, log }),
		});
		const ctl = new AbortController();
		const stop = () => {
			log.info('Stopping: finishing recordings and processing first.');
			ctl.abort();
		};
		ctx.signal?.addEventListener('abort', stop, { once: true });
		const handlers = ctx.signal
			? []
			: ['SIGINT', 'SIGTERM'].map((s) => (process.once(s, stop), s));
		try {
			await runner.run(ctl.signal);
		} finally {
			for (const s of handlers) process.removeListener(s, stop);
		}
	},

	async record(args, ctx) {
		const { values, pos } = parse(
			args,
			{
				roster: { type: 'string' },
				seconds: { type: 'string' },
				title: { type: 'string' },
				pipeline: { type: 'boolean' },
				'no-enhance': { type: 'boolean' },
			},
			{ positionals: 2 }
		);
		const [guildId, channelId] = pos;
		if (!/^\d{5,25}$/.test(guildId) || !/^\d{5,25}$/.test(channelId)) {
			throw new AgentError('The guild and channel arguments must be Discord ids (numbers).', {
				code: EXIT.USAGE,
				hint: 'Turn on Developer Mode in Discord, then right-click the server and the channel and choose Copy ID.',
			});
		}
		if (!values.roster) {
			throw new AgentError(
				'--roster is required: record only captures the people you list.',
				{
					code: EXIT.USAGE,
					hint: 'Example: --roster 123456789012345678:Alice,234567890123456789:Bob (user ids, name optional). Only people who agreed to be recorded belong here.',
				}
			);
		}
		const users = String(values.roster)
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => {
				const [id, ...name] = s.split(':');
				if (!/^[0-9]{5,25}$/.test(id))
					throw new AgentError(`"${id}" in --roster is not a Discord user id.`, {
						code: EXIT.USAGE,
					});
				return { user_id: id, name: name.join(':') || id, avatar_url: null };
			});
		const seconds = numberFlag(values, 'seconds');
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		const botToken = readToken(cfg.bot_token_env, 'Discord bot token', ctx.env);
		// Show each person's own picture (and their name, if --roster gave only an id).
		for (const u of users) {
			const p = await lookupProfile({
				botToken,
				guildId,
				userId: u.user_id,
				fetch: ctx.fetch,
			});
			u.avatar_url = p.avatar_url;
			if (u.name === u.user_id && p.name) u.name = p.name;
		}
		const voice = (
			ctx.voiceFactory ??
			((/** @type {any} */ o) =>
				new DiscordVoiceSource({ botToken: o.botToken, guildId: o.guildId, log }))
		)({ guildId, channelId, botToken, log });
		const sid = `manual-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
		const dir = path.join(cfg.output_dir, `session-${sid}`);
		const recorder = new SessionRecorder({
			sessionId: sid,
			guildId,
			channelId,
			title: values.title ?? 'Manual recording',
			dir,
			voice,
			client: new NullClient(log),
			getRoster: async () => ({ users }),
			log,
			emptyStopMs: cfg.empty_stop_minutes * 60_000,
		});
		await recorder.start();
		ctx.out(
			`Recording to ${dir}\n${seconds ? `Stopping in ${seconds} s.` : 'Press Ctrl+C to stop.'}\n`
		);
		await new Promise((resolve) => {
			const timer = seconds ? setTimeout(resolve, seconds * 1000) : null;
			const stop = () => (timer && clearTimeout(timer), resolve(undefined));
			recorder.once('stopped', stop);
			if (ctx.signal) ctx.signal.addEventListener('abort', stop, { once: true });
			else
				for (const s of /** @type {const} */ (['SIGINT', 'SIGTERM'])) process.once(s, stop);
		});
		const manifest = await recorder.stop('manual');
		ctx.out(`Saved ${manifest.speakers.length} speaker track(s) in ${dir}\n`);
		if (values.pipeline) {
			await runPipeline(dir, {
				config: cfg,
				settings: {},
				log,
				flags: values['no-enhance'] ? { enhance: false } : undefined,
			});
			ctx.out('Processing done.\n');
		} else {
			ctx.out(
				`Next: spacebot-recorder enhance ${dir} && spacebot-recorder transcribe ${dir} && spacebot-recorder render ${dir}\n`
			);
		}
	},

	async enhance(args, ctx) {
		const { values, pos } = parse(
			args,
			{
				'no-enhance': { type: 'boolean' },
				polish: { type: 'boolean' },
				'no-polish': { type: 'boolean' },
				'target-lufs': { type: 'string' },
				force: { type: 'boolean' },
			},
			{ positionals: 1 }
		);
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		const o = resolveEnhanceOptions({
			config: cfg,
			flags: {
				enhance: values['no-enhance'] ? false : undefined,
				polish: values.polish ? true : values['no-polish'] ? false : undefined,
				targetLufs: numberFlag(values, 'target-lufs'),
			},
		});
		await enhanceSession(sessionDir(pos[0]), {
			enabled: o.enabled,
			polish: o.polish,
			targetLufs: o.targetLufs,
			force: values.force,
			log,
		});
		ctx.out(
			o.enabled
				? `Enhanced tracks written to ${path.join(pos[0], 'tracks', 'enhanced')}\n`
				: 'Enhancement is off; the raw tracks are used.\n'
		);
	},

	async transcribe(args, ctx) {
		const { values, pos } = parse(
			args,
			{
				provider: { type: 'string' },
				language: { type: 'string' },
				model: { type: 'string' },
				'cpu-model': { type: 'string' },
				vocabulary: { type: 'string' },
				source: { type: 'string' },
				command: { type: 'string' },
				force: { type: 'boolean' },
			},
			{ positionals: 1 }
		);
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		const dir = sessionDir(pos[0]);
		let provider = values.provider ?? cfg.transcribe.provider;
		if (provider === 'auto') provider = 'local';
		if (!['none', 'local', 'spacebot'].includes(provider)) {
			throw new AgentError(`Unknown provider "${provider}".`, {
				code: EXIT.USAGE,
				hint: 'Use none, local or spacebot.',
			});
		}
		const client = provider === 'spacebot' ? makeClient(cfg, ctx.env, log) : undefined;
		const t = await transcribeSession(dir, {
			provider,
			language: values.language ?? cfg.transcribe.language,
			model: values.model ?? cfg.transcribe.model,
			cpuModel: values['cpu-model'] ?? cfg.transcribe.cpu_model,
			vocabulary: values.vocabulary ?? cfg.transcribe.vocabulary,
			source: /** @type {any} */ (values.source ?? cfg.transcribe.source),
			command: values.command ?? cfg.transcribe.command,
			template: cfg.render.template,
			client,
			log,
			force: values.force,
		});
		ctx.out(`${t.words.length} words, ${t.captions.length} captions written to ${dir}\n`);
	},

	async render(args, ctx) {
		const { values, pos } = parse(
			args,
			{
				template: { type: 'string' },
				brand: { type: 'string' },
				'no-brand': { type: 'boolean' },
				encoder: { type: 'string' },
				outputs: { type: 'string' },
				'segment-seconds': { type: 'string' },
				concurrency: { type: 'string' },
				force: { type: 'boolean' },
				'keep-work': { type: 'boolean' },
			},
			{ positionals: 1 }
		);
		if (values.brand && values['no-brand']) {
			throw new AgentError('--brand and --no-brand cannot be used together.', {
				code: EXIT.USAGE,
			});
		}
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		// The server's brand is fetched when there is a connection (an agent token in the
		// environment); with none, the render uses the brand saved in the session folder.
		const wantsServerBrand =
			!values.brand && !values['no-brand'] && ctx.env[cfg.agent_token_env];
		const files = await renderSession(sessionDir(pos[0]), {
			client: wantsServerBrand ? makeClient(cfg, ctx.env, log) : undefined,
			brand: values.brand ? path.resolve(expandHome(values.brand)) : undefined,
			useBrand: !values['no-brand'],
			outputs: values.outputs
				? String(values.outputs)
						.split(',')
						.map((s) => s.trim())
				: /** @type {any} */ (cfg.render.outputs),
			template: values.template ?? cfg.render.template,
			encoder: values.encoder ?? cfg.render.encoder,
			segmentSeconds: numberFlag(values, 'segment-seconds') ?? cfg.render.segment_seconds,
			concurrency: numberFlag(values, 'concurrency') ?? cfg.render.concurrency,
			force: values.force,
			keepWork: values['keep-work'],
			log,
		});
		for (const f of files) ctx.out(`${f.name}  ${(f.bytes / 1e6).toFixed(1)} MB\n`);
	},

	async upload(args, ctx) {
		const { values, pos } = parse(
			args,
			{ output: { type: 'string' }, 'dry-run': { type: 'boolean' } },
			{ positionals: 1 }
		);
		if (values.output && !(values.output in VIDEO_FILES)) {
			throw new AgentError(
				`--output must be one of ${Object.keys(VIDEO_FILES).join(', ')} (the audio mix cannot go to YouTube).`,
				{ code: EXIT.USAGE }
			);
		}
		const cfg = loadCfg(values, ctx.env);
		const log = makeLogger(cfg, ctx.env, ctx.redact);
		const dir = sessionDir(pos[0]);
		const manifest = readManifest(dir);
		const client = makeClient(cfg, ctx.env, log);
		if (ctx.fetch) client.fetch = ctx.fetch;
		const uploader = new YoutubeUploader({
			client,
			config: cfg,
			log,
			fetch: ctx.fetch,
			dryRun: !!values['dry-run'],
			dir,
		});
		const list = await uploader.pending({
			sessionId: String(manifest.session_id),
			output: values.output,
		});
		if (list.length === 0) {
			ctx.out(
				'Nothing is approved for upload for this session.\nA server administrator approves each video on the SpaceBot dashboard: Release Rooms, YouTube.\n'
			);
			return;
		}
		let failed = 0;
		for (const u of list) {
			const result = await uploader.processOne(u);
			if (result === 'failed') failed++;
		}
		ctx.out(
			values['dry-run']
				? `${list.length} upload${list.length === 1 ? '' : 's'} would run. Nothing was sent.\n`
				: `${list.length - failed} of ${list.length} uploaded.\n`
		);
		return failed ? EXIT.FAILURE : EXIT.OK;
	},

	async status(args, ctx) {
		const { values } = parse(args, { json: { type: 'boolean' } });
		const cfg = loadCfg(values, ctx.env);
		const sessions = [];
		if (fs.existsSync(cfg.output_dir)) {
			for (const name of fs
				.readdirSync(cfg.output_dir)
				.filter((n) => n.startsWith('session-'))
				.sort()) {
				const dir = path.join(cfg.output_dir, name);
				try {
					const m = readManifest(dir);
					const has = (/** @type {string} */ f) => fs.existsSync(path.join(dir, f));
					sessions.push({
						name,
						title: m.title,
						started_at: m.started_at,
						state: m.ended_at ? 'finished' : 'recording or interrupted',
						speakers: m.speakers.length,
						skipped: m.skipped.length,
						duration_s: Math.round(m.duration_ms / 1000),
						enhanced: Boolean(m.enhance?.enabled),
						transcribed: has('transcript.json'),
						rendered: ['video-16x9.mp4', 'video-9x16.mp4', 'audio-mix.mp3'].filter(has),
					});
				} catch {
					// a folder that is not a session
				}
			}
		}
		const queueFile = path.join(cfg.output_dir, '.queue', 'queue.jsonl');
		const queued = fs.existsSync(queueFile)
			? fs.readFileSync(queueFile, 'utf8').split('\n').filter(Boolean).length
			: 0;
		if (values.json) {
			ctx.out(
				`${JSON.stringify({ output_dir: cfg.output_dir, queued_reports: queued, sessions }, null, 2)}\n`
			);
			return;
		}
		ctx.out(`Output folder: ${cfg.output_dir}\nReports waiting for the server: ${queued}\n`);
		if (sessions.length === 0) ctx.out('No sessions yet.\n');
		for (const s of sessions) {
			ctx.out(
				`\n${s.name}  "${s.title}"  ${s.started_at}\n  ${s.state}, ${s.duration_s} s, ${s.speakers} speaker(s), ${s.skipped} skipped\n  enhanced: ${s.enhanced ? 'yes' : 'no'}  transcribed: ${s.transcribed ? 'yes' : 'no'}  rendered: ${s.rendered.join(', ') || 'none'}\n`
			);
		}
	},

	async doctor(args, ctx) {
		const { values } = parse(args, {});
		const cfg = loadCfg(values, ctx.env);
		const checks = await runDoctor({ config: cfg, env: ctx.env, fetch: ctx.fetch });
		const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
		for (const c of checks) ctx.out(`[${mark[c.status]}] ${c.name}: ${ctx.redact(c.detail)}\n`);
		const failed = checks.filter((c) => c.status === 'fail');
		if (failed.length) {
			ctx.out(`\n${failed.length} problem(s) to fix before the agent can run.\n`);
			return failed[0].code ?? EXIT.FAILURE;
		}
		ctx.out('\nAll required checks passed.\n');
		return EXIT.OK;
	},
};

const isEntry = (() => {
	try {
		return (
			process.argv[1] &&
			fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
})();
if (isEntry) {
	main(process.argv.slice(2)).then((code) => process.exit(code));
}
