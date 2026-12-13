import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM modules without type declarations
import { AgentRunner } from '../../scripts/recorder-agent/lib/runner.mjs';
// @ts-expect-error plain ESM
import { ServerClient } from '../../scripts/recorder-agent/lib/client.mjs';
// @ts-expect-error plain ESM
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
// @ts-expect-error plain ESM
import { FakeVoiceSource } from '../../scripts/recorder-agent/testing/fake-voice.mjs';
// @ts-expect-error plain ESM
import { buildSyntheticSession } from '../../scripts/recorder-agent/testing/synth.mjs';
// @ts-expect-error plain ESM
import { createLogger, silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';
// @ts-expect-error plain ESM
import { createRedactor } from '../../scripts/recorder-agent/lib/redact.mjs';
// @ts-expect-error plain ESM
import { normalizeConfig } from '../../scripts/recorder-agent/lib/config.mjs';
import {
	resolveProvider,
	resolveOutputs,
	listArtifacts,
	cleanupOldSessions,
	// @ts-expect-error plain ESM
} from '../../scripts/recorder-agent/lib/pipeline.mjs';
// @ts-expect-error plain ESM
import { DiscordVoiceSource } from '../../scripts/recorder-agent/lib/discord-voice.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const noSleep = async () => {};

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-runner-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('pipeline helpers', () => {
	it('only sends audio to SpaceBot when the owner config says so', () => {
		const warnings: string[] = [];
		const log = { warn: (m: string) => warnings.push(m) } as any;
		expect(resolveProvider('spacebot', 'none')).toBe('spacebot');
		expect(resolveProvider('local', 'spacebot')).toBe('local');
		expect(resolveProvider('none', 'local')).toBe('none');
		expect(resolveProvider('auto', 'local')).toBe('local');
		expect(resolveProvider('auto', 'none')).toBe('none');
		expect(resolveProvider('auto', 'spacebot', log)).toBe('none');
		expect(warnings[0]).toMatch(/no audio is sent/);
		expect(resolveProvider('auto', undefined)).toBe('none');
	});

	it('keeps known output names and falls back when the job gives none', () => {
		expect(resolveOutputs(['audio', 'gif', 'video16x9'], ['audio'])).toEqual([
			'audio',
			'video16x9',
		]);
		expect(resolveOutputs(undefined, ['video9x16'])).toEqual(['video9x16']);
		expect(resolveOutputs([], ['audio'])).toEqual(['audio']);
	});

	it('lists artifacts: enhanced tracks as track, raw ones as track_raw', () => {
		const dir = path.join(tmp, 'artifacts');
		buildSyntheticSession(dir, {
			durationMs: 2000,
			speakers: [{ user_id: '111', name: 'A', freq: 300, bursts: [[100, 900]] }],
		});
		let kinds = listArtifacts(dir).map((f: any) => `${f.kind}:${f.name}`);
		expect(kinds).toEqual(['track:tracks/111.ogg', 'manifest:manifest.json']);
		// With an enhanced file the pair appears.
		fs.mkdirSync(path.join(dir, 'tracks', 'enhanced'));
		fs.writeFileSync(path.join(dir, 'tracks', 'enhanced', '111.flac'), 'x');
		const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
		m.speakers[0].track_enhanced = 'tracks/enhanced/111.flac';
		fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
		fs.writeFileSync(path.join(dir, 'captions.srt'), '');
		kinds = listArtifacts(dir, [{ name: 'audio-mix.mp3', bytes: 1, kind: 'audio' }]).map(
			(f: any) => `${f.kind}:${f.name}`
		);
		expect(kinds).toEqual([
			'track:tracks/enhanced/111.flac',
			'track_raw:tracks/111.ogg',
			'manifest:manifest.json',
			'captions:captions.srt',
			'audio:audio-mix.mp3',
		]);
	});

	it('deletes only old finished session folders', () => {
		const out = path.join(tmp, 'retention');
		const make = (name: string, endedAt: string | null) => {
			fs.mkdirSync(path.join(out, name), { recursive: true });
			fs.writeFileSync(
				path.join(out, name, 'manifest.json'),
				JSON.stringify({ ended_at: endedAt })
			);
		};
		const now = Date.parse('2026-12-12T00:00:00Z');
		make('session-old', '2026-10-01T00:00:00Z');
		make('session-new', '2026-12-10T00:00:00Z');
		make('session-running', null);
		make('session-kept', '2026-01-01T00:00:00Z');
		make('not-a-session', '2020-01-01T00:00:00Z');
		const removed = cleanupOldSessions(out, 30, {
			now,
			keep: new Set([path.join(out, 'session-kept')]),
		});
		expect(removed).toEqual(['session-old']);
		expect(fs.readdirSync(out).sort()).toEqual([
			'not-a-session',
			'session-kept',
			'session-new',
			'session-running',
		]);
		expect(cleanupOldSessions(out, 0, { now })).toEqual([]);
	});
});

describe('agent runner', () => {
	let server: any;
	beforeEach(async () => {
		server = new FakeRecorderServer();
		await server.listen();
	});
	afterEach(() => server.close());

	const SETTINGS = {
		transcribe: 'none',
		language: 'en',
		template: 'default',
		outputs: ['audio'],
		retention_days: 0,
	};
	const startJob = (over: Record<string, unknown> = {}) => ({
		id: 'job-start',
		type: 'start',
		session_id: 's1',
		guild_id: '123456789012345678',
		channel_id: '223456789012345678',
		title: 'Game night',
		settings: SETTINGS,
		...over,
	});

	function makeRunner(opts: { pipeline?: any; log?: any } = {}) {
		const out = fs.mkdtempSync(path.join(tmp, 'out-'));
		const config = normalizeConfig({ output_dir: out, server_url: server.url });
		const client = new ServerClient({
			baseUrl: server.url,
			token: server.token,
			sleep: noSleep,
			retries: 0,
		});
		const voice = new FakeVoiceSource();
		const factoryCalls: any[] = [];
		const runner = new AgentRunner({
			config,
			client,
			log: opts.log ?? silentLogger(),
			voiceFactory: (o: any) => (factoryCalls.push(o), voice),
			pipeline: opts.pipeline,
			recorderOptions: { tickMs: 0, rosterRefreshMs: 0 },
			sleep: noSleep,
		});
		return { runner, client, voice, out, config, factoryCalls };
	}

	it('rejects a job with a path-like or malformed id without touching the disk', async () => {
		const { runner, out } = makeRunner();
		server.addJob(startJob({ session_id: '../../etc' }));
		server.addJob(startJob({ id: 'job-2', guild_id: 'abc' }));
		await runner.pollOnce();
		expect(server.statuses.map((s: any) => s.status)).toEqual(['failed', 'failed']);
		expect(fs.readdirSync(out)).toEqual([]);
	});

	it('fails a stop job for a session it does not know, and an unknown job type', async () => {
		const { runner } = makeRunner();
		server.addJob({ id: 'j1', type: 'stop', session_id: 'nope' });
		server.addJob({ id: 'j2', type: 'dance', session_id: 'x' });
		await runner.pollOnce();
		expect(server.statuses).toEqual([
			{ job: 'j1', status: 'failed', detail: expect.stringMatching(/No recording/) },
			{ job: 'j2', status: 'failed', detail: expect.stringMatching(/Unknown job type/) },
		]);
	});

	it('keeps polling when the server is down and does not throw', async () => {
		const { runner } = makeRunner();
		server.down = true;
		await expect(runner.pollOnce()).resolves.toBeUndefined();
		server.down = false;
		server.addJob({ id: 'j3', type: 'stop', session_id: 'nope' });
		await runner.pollOnce();
		expect(server.statuses[0].job).toBe('j3');
	});

	it('runs start, record, stop and the pipeline, and reports status, events and artifacts', async () => {
		const calls: any[] = [];
		const pipeline = async (dir: string, o: any) => {
			calls.push({ dir, settings: o.settings });
			o.client.queueArtifacts('s1', [{ name: 'audio-mix.mp3', bytes: 1, kind: 'audio' }]);
			await o.client.flush();
			return { files: [] };
		};
		const { runner, voice, out, factoryCalls } = makeRunner({ pipeline });
		server.setRoster('s1', [{ user_id: '111', name: 'Alice' }]);
		server.addJob(startJob());
		await runner.pollOnce();
		expect(factoryCalls).toEqual([
			{ guildId: '123456789012345678', channelId: '223456789012345678' },
		]);
		expect(voice.started).toBe(true);
		expect(runner.recording).toBe(true);
		// Polling the same job again does nothing; a second start for the session is ignored.
		server.addJob(startJob());
		server.addJob(startJob({ id: 'job-dup' }));
		await runner.pollOnce();
		expect(factoryCalls).toHaveLength(1);

		const rec = runner.sessions.get('s1').recorder;
		voice.speaking('111');
		voice.speaking('999'); // not cleared
		await new Promise((r) => setTimeout(r, 30));
		voice.talk('111', { at: rec.startedAtMs + 100, ms: 400 });
		server.addJob({ id: 'job-stop', type: 'stop', session_id: 's1' });
		await runner.pollOnce();
		await Promise.all(runner.background);
		await runner.client.flush();

		expect(calls).toHaveLength(1);
		expect(calls[0].dir).toBe(path.join(out, 'session-s1'));
		expect(calls[0].settings).toEqual(SETTINGS);
		const manifest = JSON.parse(
			fs.readFileSync(path.join(out, 'session-s1', 'manifest.json'), 'utf8')
		);
		expect(manifest.speakers.map((s: any) => s.user_id)).toEqual(['111']);
		expect(manifest.skipped).toEqual([{ user_id: '999', reason: 'not_on_cleared_roster' }]);
		const byJob = (id: string) =>
			server.statuses.filter((s: any) => s.job === id).map((s: any) => s.status);
		expect(byJob('job-start')).toEqual(
			['running', 'running', 'done'].slice(0, 1).concat(['done'])
		);
		expect(byJob('job-stop')).toEqual(['running', 'done']);
		expect(byJob('job-dup')).toEqual(['running']);
		expect(server.eventsFor('s1').map((e: any) => e.type)).toEqual(
			expect.arrayContaining([
				'agent_joined',
				'recording_started',
				'speaker_started',
				'speaker_skipped',
				'recording_stopped',
				'agent_left',
			])
		);
		expect(server.artifacts[0].files[0].kind).toBe('audio');
		expect(runner.sessions.size).toBe(0);
	});

	it('reports a pipeline failure as failed, with any token in the message redacted', async () => {
		const secret = 'sekrit-bot-token-abcdef123456';
		const lines: string[] = [];
		const log = createLogger({
			redact: createRedactor([secret]),
			write: (l: string) => lines.push(l),
		});
		const pipeline = async () => {
			throw new Error(`render exploded while using ${secret}`);
		};
		const { runner, voice } = makeRunner({ pipeline, log });
		server.setRoster('s1', [{ user_id: '111', name: 'Alice' }]);
		server.addJob(startJob());
		await runner.pollOnce();
		voice.speaking('111');
		server.addJob({ id: 'job-stop', type: 'stop', session_id: 's1' });
		await runner.pollOnce();
		await Promise.all(runner.background);
		await runner.client.flush();
		const failed = server.statuses.filter((s: any) => s.status === 'failed');
		expect(failed.map((s: any) => s.job).sort()).toEqual(['job-start', 'job-stop']);
		expect(JSON.stringify(server.statuses)).not.toContain(secret);
		expect(lines.join('\n')).not.toContain(secret);
		expect(server.eventsFor('s1').some((e: any) => e.type === 'error')).toBe(true);
	});

	it('reports a failed join and frees the session', async () => {
		const { runner, voice } = makeRunner();
		voice.start = async () => {
			throw new Error('The bot lacks permission in this channel: Connect.');
		};
		server.addJob(startJob());
		await runner.pollOnce();
		expect(server.statuses).toEqual([
			{ job: 'job-start', status: 'failed', detail: expect.stringContaining('Connect') },
		]);
		expect(runner.sessions.size).toBe(0);
	});

	it('uses a 5 s poll while recording and 15 s when idle', async () => {
		const waits: number[] = [];
		const { runner, voice } = makeRunner();
		runner.sleep = async (ms: number, signal: AbortSignal) => {
			waits.push(ms);
			if (waits.length === 2) ctl.abort();
		};
		const ctl = new AbortController();
		server.setRoster('s1', []);
		server.addJob(startJob());
		void voice;
		await runner.run(ctl.signal);
		// First loop: the start job began a recording, so the next wait is the busy one; the second wait ends the run.
		expect(waits[0]).toBe(5000);
		expect(runner.idlePollMs).toBe(15_000);
	});

	it.skipIf(!hasFfmpeg)(
		'end to end with the real pipeline: enhanced and raw tracks, mixdown, artifacts',
		async () => {
			const { runner, voice, out } = makeRunner();
			server.setRoster('s1', [{ user_id: '111', name: 'Alice' }]);
			server.addJob(startJob());
			await runner.pollOnce();
			const rec = runner.sessions.get('s1').recorder;
			voice.speaking('111');
			await new Promise((r) => setTimeout(r, 30));
			voice.talk('111', { at: rec.startedAtMs + 100, ms: 1500 });
			await new Promise((r) => setTimeout(r, 1700));
			server.addJob({ id: 'job-stop', type: 'stop', session_id: 's1' });
			await runner.pollOnce();
			await Promise.all(runner.background);
			await runner.client.flush();
			const dir = path.join(out, 'session-s1');
			for (const f of [
				'tracks/111.ogg',
				'tracks/enhanced/111.flac',
				'transcript.json',
				'captions.srt',
				'audio-mix.mp3',
			]) {
				expect(
					fs.existsSync(path.join(dir, f)),
					f + ' ' + JSON.stringify(server.statuses)
				).toBe(true);
			}
			const kinds = Object.fromEntries(
				server.artifacts[0].files.map((f: any) => [f.name, f.kind])
			);
			expect(kinds).toMatchObject({
				'tracks/enhanced/111.flac': 'track',
				'tracks/111.ogg': 'track_raw',
				'audio-mix.mp3': 'audio',
				'transcript.json': 'transcript',
			});
			expect(
				server.statuses.filter((s: any) => s.job === 'job-stop').map((s: any) => s.status)
			).toEqual(['running', 'done']);
		},
		60_000
	);
});

// A stand-in for discord.js and @discordjs/voice, enough to check what the source asks of them.
function fakeDiscord(opts: { perms?: string[]; voiceChannel?: boolean } = {}) {
	const log: any = { joins: [], destroyed: 0, subscribes: [] as string[], destroyedExisting: 0 };
	const receiver: any = {
		speaking: new EventEmitter(),
		subscribe(userId: string) {
			const s: any = new EventEmitter();
			s.destroy = () => s.emit('close');
			log.subscribes.push(userId);
			log.lastStream = s;
			return s;
		},
	};
	const connection: any = Object.assign(new EventEmitter(), {
		receiver,
		destroy: () => log.destroyed++,
	});
	const channel: any = {
		isVoiceBased: () => opts.voiceChannel ?? true,
		permissionsFor: () => ({
			has: (p: string) => (opts.perms ?? ['ViewChannel', 'Connect']).includes(p),
		}),
		members: {
			filter: (fn: any) => ({
				size: [{ user: { bot: false } }, { user: { bot: true } }].filter(fn).length,
			}),
		},
	};
	const guild: any = {
		voiceAdapterCreator: {},
		channels: { fetch: async () => channel },
		members: { me: {}, fetchMe: async () => ({}) },
	};
	class Client extends EventEmitter {
		user = { id: 'bot-1' };
		users = { cache: new Map([['other-bot', { bot: true }]]) };
		guilds = { fetch: async () => guild };
		async login() {}
		isReady() {
			return true;
		}
		async destroy() {
			log.clientDestroyed = true;
		}
	}
	const discord = {
		Client,
		GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 128 },
		PermissionFlagsBits: { ViewChannel: 'ViewChannel', Connect: 'Connect' },
	};
	const voice = {
		joinVoiceChannel: (o: any) => (log.joins.push(o), connection),
		entersState: async () => {},
		VoiceConnectionStatus: {
			Ready: 'ready',
			Disconnected: 'disconnected',
			Signalling: 's',
			Connecting: 'c',
		},
		EndBehaviorType: { AfterSilence: 1 },
		getVoiceConnection: () => ({ destroy: () => log.destroyedExisting++ }),
	};
	return { deps: { discord, voice }, log, connection, receiver };
}

describe('Discord voice source (with a fake Discord)', () => {
	it('joins muted with DAVE on, announces speakers, and records only after subscribe', async () => {
		const f = fakeDiscord();
		const src = new DiscordVoiceSource({
			botToken: 'x'.repeat(30),
			guildId: 'g',
			deps: f.deps,
			log: silentLogger(),
		});
		const speakers: string[] = [];
		const packets: any[] = [];
		const members: number[] = [];
		src.on('speaker', (e: any) => speakers.push(e.userId));
		src.on('packet', (e: any) => packets.push(e));
		src.on('members', (e: any) => members.push(e.count));
		await src.start('c');
		expect(f.log.joins[0]).toMatchObject({
			channelId: 'c',
			guildId: 'g',
			selfMute: true,
			selfDeaf: false,
			daveEncryption: true,
		});
		expect(f.log.destroyedExisting).toBe(1); // a lingering connection from a crashed run is dropped
		expect(members).toEqual([1]); // bots are not counted
		f.receiver.speaking.emit('start', 'u1');
		f.receiver.speaking.emit('start', 'bot-1'); // itself
		f.receiver.speaking.emit('start', 'other-bot'); // another bot
		expect(speakers).toEqual(['u1']);
		expect(f.log.subscribes).toEqual([]); // nothing is listened to yet
		src.subscribe('u1');
		src.subscribe('u1'); // idempotent
		expect(f.log.subscribes).toEqual(['u1']);
		f.log.lastStream.emit('data', Buffer.from([1, 2, 3]));
		expect(packets).toHaveLength(1);
		expect(packets[0]).toMatchObject({ userId: 'u1', packet: Buffer.from([1, 2, 3]) });
		expect(typeof packets[0].at).toBe('number');
		src.unsubscribe('u1');
		src.subscribe('u1'); // after the stream closed it can be subscribed again
		expect(f.log.subscribes).toEqual(['u1', 'u1']);
		await src.stop();
		expect(f.log.destroyed).toBeGreaterThanOrEqual(1);
		expect(f.log.clientDestroyed).toBe(true);
	});

	it('explains a missing permission and a channel that is not a voice channel', async () => {
		const noConnect = new DiscordVoiceSource({
			botToken: 't',
			guildId: 'g',
			deps: fakeDiscord({ perms: ['ViewChannel'] }).deps,
		});
		await expect(noConnect.start('c')).rejects.toMatchObject({
			message: expect.stringContaining('Connect'),
			exitCode: 5,
			hint: expect.stringMatching(/Connect/),
		});
		const text = new DiscordVoiceSource({
			botToken: 't',
			guildId: 'g',
			deps: fakeDiscord({ voiceChannel: false }).deps,
		});
		await expect(text.start('c')).rejects.toMatchObject({
			message: expect.stringContaining('not a voice channel'),
			exitCode: 5,
		});
	});

	it('turns a rejected login into an actionable error without echoing the token', async () => {
		const f = fakeDiscord();
		f.deps.discord.Client.prototype.login = async () => {
			throw new Error('An invalid token was provided.');
		};
		const src = new DiscordVoiceSource({
			botToken: 'super-secret-token-value',
			guildId: 'g',
			deps: f.deps,
		});
		const err: any = await src.start('c').catch((e: Error) => e);
		expect(err.exitCode).toBe(5);
		expect(err.hint).toMatch(/bot_token_env/);
		expect(err.message).not.toContain('super-secret');
	});
});
