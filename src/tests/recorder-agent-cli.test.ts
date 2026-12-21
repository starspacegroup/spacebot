/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../../scripts/recorder-agent/cli.mjs';
import { loadConfig, normalizeConfig } from '../../scripts/recorder-agent/lib/config.mjs';
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
import { FakeVoiceSource } from '../../scripts/recorder-agent/testing/fake-voice.mjs';
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-cli-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const BOT_TOKEN = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GabcDE', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');

function run(argv: string[], extra: Record<string, any> = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const env = {
		HOME: tmp,
		SPACEBOT_AGENT_TOKEN: AGENT_TOKEN,
		DISCORD_BOT_TOKEN: BOT_TOKEN,
		...(extra.env ?? {}),
	};
	return main(argv, {
		// No test talks to the real Discord: a profile lookup just gets a 404.
		...(argv[0] === 'record' ? { fetch: async () => new Response('{}', { status: 404 }) } : {}),
		...extra,
		env,
		stdout: (t: string) => out.push(t),
		stderr: (t: string) => err.push(t),
	}).then((code: number) => ({
		code,
		out: out.join(''),
		err: err.join(''),
	}));
}

function configFile(name: string, overrides: Record<string, unknown> = {}) {
	const dir = path.join(tmp, name);
	fs.mkdirSync(dir, { recursive: true });
	const out = path.join(dir, 'recordings');
	const file = path.join(dir, 'config.yaml');
	const body = Object.entries({ output_dir: out, ...overrides })
		.map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : JSON.stringify(v)}`)
		.join('\n');
	fs.writeFileSync(file, body + '\n');
	return { file, out };
}

describe('help and errors', () => {
	it('prints usage, the version, and per-command help', async () => {
		expect((await run([])).code).toBe(2);
		const help = await run(['--help']);
		expect(help.code).toBe(0);
		expect(help.out).toMatch(/init .*Write the config/);
		expect((await run(['--version'])).out).toMatch(/^\d+\.\d+\.\d+/);
		expect((await run(['record', '--help'])).out).toMatch(/--roster/);
	});

	it('says what to do about an unknown command and exits 2', async () => {
		const r = await run(['launch']);
		expect(r.code).toBe(2);
		expect(r.err).toMatch(/Unknown command "launch"/);
		expect(r.err).toMatch(/hint: .*--help/);
	});

	it('never accepts a token as a flag and points to the environment instead', async () => {
		const r = await run(['init', '--agent-token', 'abc']);
		expect(r.code).toBe(2);
		expect(r.err).toMatch(/hint: Tokens are never accepted as flags/);
	});

	it('masks a token even when it ends up in an error message', async () => {
		const r = await run(['render', `/nowhere/${BOT_TOKEN}`]);
		expect(r.code).toBe(2);
		expect(r.err).not.toContain(BOT_TOKEN);
		expect(r.err).toContain('[redacted]');
	});
});

describe('init and config', () => {
	it('writes a config from flags with the token variable names, not tokens, and mode 600', async () => {
		const file = path.join(tmp, 'init-a', 'config.yaml');
		const r = await run([
			'init',
			'--config',
			file,
			'--server-url',
			'https://example.test/',
			'--agent-token-env',
			'MY_AGENT',
			'--transcribe-provider',
			'local',
			'--no-enhance',
			'--target-lufs',
			'-18',
			'--output-dir',
			path.join(tmp, 'rec'),
		]);
		expect(r.code).toBe(0);
		expect(r.out).toContain('export MY_AGENT=');
		const text = fs.readFileSync(file, 'utf8');
		expect(text).toContain('server_url: https://example.test');
		expect(text).toContain('agent_token_env: MY_AGENT');
		expect(text).not.toContain(AGENT_TOKEN);
		expect(text).not.toContain(BOT_TOKEN);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const cfg = loadConfig(file, { env: {} });
		expect(cfg).toMatchObject({
			enhance: false,
			target_lufs: -18,
			transcribe: { provider: 'local' },
		});
	});

	it('uses SPACEBOT_SERVER_URL, refuses to overwrite, and overwrites with --force', async () => {
		const file = path.join(tmp, 'init-b', 'config.yaml');
		const env = { SPACEBOT_SERVER_URL: 'https://from-env.test' };
		expect((await run(['init', '--config', file], { env })).code).toBe(0);
		expect(fs.readFileSync(file, 'utf8')).toContain('https://from-env.test');
		const again = await run(['init', '--config', file]);
		expect(again.code).toBe(2);
		expect(again.err).toMatch(/already exists/);
		expect(
			(await run(['init', '--config', file, '--force', '--server-url', 'https://two.test']))
				.code
		).toBe(0);
	});

	it('rejects a token value where an environment variable name belongs', async () => {
		const r = await run([
			'init',
			'--config',
			path.join(tmp, 'init-c', 'c.yaml'),
			'--agent-token-env',
			AGENT_TOKEN,
		]);
		expect(r.code).toBe(2);
		expect(r.err).toMatch(/hold the NAME of a variable/);
		expect(r.err).not.toContain(AGENT_TOKEN);
	});

	it('refuses a config file that contains a token', () => {
		expect(() => normalizeConfig({ agent_token: 'x' })).toThrow(/must not hold a token/);
		expect(() => normalizeConfig({ bot_token: 'x' })).toThrow(/must not hold a token/);
		expect(() => normalizeConfig({ transcribe: { provider: 'cloud' } })).toThrow(
			/provider must be one of/
		);
		expect(() => normalizeConfig({ render: { encoder: 'x265' } })).toThrow(
			/encoder must be one of/
		);
		expect(() => normalizeConfig({ target_lufs: 3 })).toThrow(/between -30 and -5/);
	});
});

describe('record (manual capture, no server)', () => {
	it('needs a roster, and valid ids', async () => {
		const { file } = configFile('rec-a');
		const noRoster = await run([
			'record',
			'123456789012345678',
			'223456789012345678',
			'--config',
			file,
		]);
		expect(noRoster.code).toBe(2);
		expect(noRoster.err).toMatch(/--roster is required/);
		const badId = await run(['record', 'abc', '2', '--roster', '111', '--config', file]);
		expect(badId.code).toBe(2);
		const badUser = await run([
			'record',
			'123456789012345678',
			'223456789012345678',
			'--roster',
			'bob',
			'--config',
			file,
		]);
		expect(badUser.err).toMatch(/not a Discord user id/);
	});

	it('records the roster only, writes the session folder, and needs the bot token', async () => {
		const { file, out } = configFile('rec-b');
		const voice = new FakeVoiceSource();
		const noToken = await run(
			[
				'record',
				'123456789012345678',
				'223456789012345678',
				'--roster',
				'11111:Alice',
				'--seconds',
				'0.2',
				'--config',
				file,
			],
			{ env: { DISCORD_BOT_TOKEN: '' }, voiceFactory: () => voice }
		);
		expect(noToken.code).toBe(2);
		expect(noToken.err).toMatch(/DISCORD_BOT_TOKEN is not set/);

		const done = run(
			[
				'record',
				'123456789012345678',
				'223456789012345678',
				'--roster',
				'11111:Alice',
				'--seconds',
				'0.8',
				'--config',
				file,
			],
			{ voiceFactory: () => voice }
		);
		await new Promise((r) => setTimeout(r, 250));
		voice.speaking('11111');
		voice.speaking('22222');
		await new Promise((r) => setTimeout(r, 30));
		voice.talk('11111', { at: Date.now() + 20, ms: 300 });
		const r = await done;
		expect(r.code).toBe(0);
		const dir = fs.readdirSync(out).find((n) => n.startsWith('session-manual-')) as string;
		const manifest = JSON.parse(fs.readFileSync(path.join(out, dir, 'manifest.json'), 'utf8'));
		expect(manifest.speakers.map((s: any) => [s.user_id, s.name])).toEqual([
			['11111', 'Alice'],
		]);
		expect(manifest.skipped).toEqual([{ user_id: '22222', reason: 'not_on_cleared_roster' }]);
		expect(r.out).toContain('spacebot-recorder render');
		expect(r.out + r.err).not.toContain(BOT_TOKEN);
	});
});

describe('offline commands on a session folder', () => {
	function session(name: string) {
		const { file, out } = configFile(name);
		const dir = path.join(out, 'session-demo');
		buildSyntheticSession(dir, {
			durationMs: 4000,
			speakers: [{ user_id: '111', name: 'Alice', freq: 300, bursts: [[500, 2500]] }],
		});
		return { file, out, dir };
	}

	it('transcribe with provider none writes the transcript files', async () => {
		const { file, dir } = session('off-a');
		const r = await run(['transcribe', dir, '--provider', 'none', '--config', file]);
		expect(r.code).toBe(0);
		expect(fs.existsSync(path.join(dir, 'transcript.json'))).toBe(true);
	});

	it('rejects a folder that is not a session and an unknown provider', async () => {
		const { file, dir } = session('off-b');
		const notSession = await run(['render', path.join(dir, 'tracks'), '--config', file]);
		expect(notSession.code).toBe(2);
		expect(notSession.err).toMatch(/not a session folder/);
		const bad = await run(['transcribe', dir, '--provider', 'cloud', '--config', file]);
		expect(bad.code).toBe(2);
		expect(bad.err).toMatch(/Unknown provider/);
	});

	it.skipIf(!hasFfmpeg)(
		'enhance then render the audio mix',
		async () => {
			const { file, dir } = session('off-c');
			const e = await run(['enhance', dir, '--config', file]);
			expect(e.code, e.err).toBe(0);
			expect(fs.existsSync(path.join(dir, 'tracks', 'enhanced', '111.flac'))).toBe(true);
			const r = await run(['render', dir, '--outputs', 'audio', '--config', file]);
			expect(r.code, r.err).toBe(0);
			expect(r.out).toMatch(/audio-mix\.mp3/);
			const off = await run(['enhance', dir, '--no-enhance', '--config', file]);
			expect(off.out).toMatch(/Enhancement is off/);
		},
		60_000
	);

	it('status lists sessions and queued reports, as text and as JSON', async () => {
		const { file, out } = session('off-d');
		fs.mkdirSync(path.join(out, '.queue'));
		fs.writeFileSync(path.join(out, '.queue', 'queue.jsonl'), '{"a":1}\n{"b":2}\n');
		const text = await run(['status', '--config', file]);
		expect(text.out).toContain('Reports waiting for the server: 2');
		expect(text.out).toContain('session-demo');
		const json = JSON.parse((await run(['status', '--json', '--config', file])).out);
		expect(json.queued_reports).toBe(2);
		expect(json.sessions[0]).toMatchObject({
			name: 'session-demo',
			speakers: 1,
			transcribed: false,
		});
	});
});

describe('doctor and run', () => {
	let server: any;
	beforeEach(async () => {
		server = new FakeRecorderServer({ token: AGENT_TOKEN });
		await server.listen();
	});
	afterEach(() => server.close());

	it('reports each check, never shows a token, and names the missing variable', async () => {
		const { file } = configFile('doc-a', { server_url: server.url });
		const ok = await run(['doctor', '--config', file]);
		expect(ok.out).toContain(
			'[ok  ] agent token: SPACEBOT_AGENT_TOKEN is set (value not shown)'
		);
		expect(ok.out).toContain('[ok  ] bot token: DISCORD_BOT_TOKEN is set (value not shown)');
		expect(ok.out).toMatch(/\[ok {2}\] server: .* is reachable/);
		expect(ok.out + ok.err).not.toContain(AGENT_TOKEN);
		expect(ok.out + ok.err).not.toContain(BOT_TOKEN);
		// Doctor must not act as a heartbeat: it never calls poll with the token.
		expect(server.polls).toBe(0);
		const missing = await run(['doctor', '--config', file], {
			env: { SPACEBOT_AGENT_TOKEN: '' },
		});
		expect(missing.out).toContain(
			'[FAIL] agent token: environment variable SPACEBOT_AGENT_TOKEN is not set'
		);
		expect(missing.code).not.toBe(0);
	});

	it('flags an unreachable server with the server exit code', async () => {
		const url = server.url;
		await server.close();
		const { file } = configFile('doc-b', { server_url: url });
		const r = await run(['doctor', '--config', file]);
		expect(r.out).toMatch(/\[FAIL\] server: cannot reach/);
		server = new FakeRecorderServer({ token: AGENT_TOKEN });
		await server.listen();
	});

	it('run needs both tokens, then polls until stopped', async () => {
		const { file } = configFile('run-a', { server_url: server.url });
		const missing = await run(['run', '--config', file], {
			env: { DISCORD_BOT_TOKEN: '' },
			signal: new AbortController().signal,
		});
		expect(missing.code).toBe(2);
		expect(missing.err).toMatch(/DISCORD_BOT_TOKEN is not set/);

		const ctl = new AbortController();
		const voice = new FakeVoiceSource();
		const running = run(['run', '--config', file], {
			voiceFactory: () => voice,
			signal: ctl.signal,
		});
		await new Promise((r) => setTimeout(r, 300));
		ctl.abort();
		const r = await running;
		expect(r.code, r.err).toBe(0);
		expect(server.polls).toBeGreaterThanOrEqual(1);
		expect(r.out + r.err).not.toContain(AGENT_TOKEN);
	});
});
