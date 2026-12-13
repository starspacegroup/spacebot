import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM modules without type declarations
import { ServerClient, ApiError } from '../../scripts/recorder-agent/lib/client.mjs';
// @ts-expect-error plain ESM
import { SessionRecorder } from '../../scripts/recorder-agent/lib/session.mjs';
// @ts-expect-error plain ESM
import { FakeRecorderServer } from '../../scripts/recorder-agent/testing/fake-server.mjs';
// @ts-expect-error plain ESM
import { FakeVoiceSource } from '../../scripts/recorder-agent/testing/fake-voice.mjs';
// @ts-expect-error plain ESM
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

let tmp: string;
let server: any;
const noSleep = async () => {};

beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-client-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(async () => {
	server = new FakeRecorderServer();
	await server.listen();
});
afterEach(() => server.close());

function client(extra: Record<string, unknown> = {}) {
	return new ServerClient({
		baseUrl: server.url,
		token: server.token,
		sleep: noSleep,
		log: silentLogger(),
		...extra,
	});
}

describe('server client against the fake server', () => {
	it('polls, receives a job and reports its status', async () => {
		const job = {
			id: 'job-1',
			type: 'start',
			session_id: 's1',
			guild_id: 'g1',
			channel_id: 'c1',
			title: 'Weekly',
			settings: {
				transcribe: 'none',
				language: 'en',
				template: 'default',
				outputs: ['audio'],
				retention_days: 0,
			},
		};
		server.addJob(job);
		const c = client();
		const res = await c.poll();
		expect(res.agent).toEqual({ id: 'agent-1', name: 'Test agent' });
		expect(res.jobs).toEqual([job]);
		expect((await c.poll()).jobs).toEqual([]);
		c.queueStatus('job-1', 'running');
		c.queueStatus('job-1', 'failed', 'no permission');
		await c.flush();
		expect(server.statuses).toEqual([
			{ job: 'job-1', status: 'running' },
			{ job: 'job-1', status: 'failed', detail: 'no permission' },
		]);
	});

	it('explains a rejected token without printing it', async () => {
		const c = new ServerClient({
			baseUrl: server.url,
			token: 'wrong-token-value',
			sleep: noSleep,
		});
		const err = await c.poll().catch((e: Error) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect((err as any).status).toBe(401);
		expect((err as Error).message).toMatch(/agent token/);
		expect((err as Error).message).not.toContain('wrong-token-value');
	});

	it('retries 5xx and network errors with growing backoff, but not a 4xx', async () => {
		const sleeps: number[] = [];
		let calls = 0;
		const flaky = async (url: string, init: any) => {
			calls++;
			if (calls === 1) throw new TypeError('fetch failed');
			if (calls === 2) return new Response('busy', { status: 503 });
			return fetch(url, init);
		};
		const c = client({
			fetch: flaky,
			sleep: async (ms: number) => void sleeps.push(ms),
			backoffMs: 100,
		});
		const res = await c.roster('s1');
		expect(res.users).toEqual([]);
		expect(calls).toBe(3);
		expect(sleeps).toEqual([100, 200]);

		calls = 0;
		const notFound = async () => (calls++, new Response('{"error":"nope"}', { status: 404 }));
		await expect(client({ fetch: notFound }).roster('s1')).rejects.toThrow(/404/);
		expect(calls).toBe(1);
	});

	it('queues events on disk while the server is down and flushes them in order later', async () => {
		const queuePath = path.join(tmp, 'queue-a', 'queue.jsonl');
		server.down = true;
		const c = client({ queuePath, retries: 0 });
		c.queueEvent('s1', { type: 'agent_joined' });
		c.queueEvent('s1', { type: 'speaker_started', user_id: '111' });
		c.queueStatus('job-9', 'done');
		const down = await c.flush();
		expect(down).toEqual({ sent: 0, dropped: 0, remaining: 3 });
		expect(fs.readFileSync(queuePath, 'utf8').trim().split('\n')).toHaveLength(3);

		// The agent restarts: the queue survives on disk. The server comes back.
		server.down = false;
		const c2 = client({ queuePath });
		expect(c2.pending).toBe(3);
		expect(await c2.flush()).toEqual({ sent: 3, dropped: 0, remaining: 0 });
		expect(server.eventsFor('s1').map((e: any) => e.type)).toEqual([
			'agent_joined',
			'speaker_started',
		]);
		expect(server.statuses).toEqual([{ job: 'job-9', status: 'done' }]);
		expect(fs.existsSync(queuePath)).toBe(false);
	});

	it('sends events in batches of at most 100', async () => {
		const c = client();
		for (let i = 0; i < 230; i++)
			c.queueEvent('s1', { type: 'speaker_started', user_id: String(i) });
		await c.flush();
		expect(server.eventsFor('s1')).toHaveLength(230);
		expect(server.eventsFor('s1')[229].user_id).toBe('229');
	});

	it('keeps the queue on 401 but drops an entry the server will never accept', async () => {
		const bad = new ServerClient({
			baseUrl: server.url,
			token: 'nope',
			sleep: noSleep,
			retries: 0,
		});
		bad.queueEvent('s1', { type: 'agent_left' });
		expect((await bad.flush()).remaining).toBe(1);

		const reject = async () => new Response('{"error":"unknown session"}', { status: 404 });
		const c = client({ fetch: reject });
		c.queueArtifacts('gone', [{ name: 'a.mp4', bytes: 1, kind: 'video' }]);
		expect(await c.flush()).toEqual({ sent: 0, dropped: 1, remaining: 0 });
	});

	it('rejects an event type that is not in the protocol', () => {
		expect(() => client().queueEvent('s1', { type: 'made_up' })).toThrow(/Unknown event type/);
	});

	it('sends a transcription chunk as raw audio with the language', async () => {
		server.transcriber = () => ({ words: [{ word: 'hi', start: 0.1, end: 0.4 }], text: 'hi' });
		const res = await client().transcribeChunk('s1', Buffer.from('OggS fake'), {
			language: 'fr',
			contentType: 'audio/ogg',
		});
		expect(res.text).toBe('hi');
		expect(server.transcribed).toEqual([
			{ session: 's1', bytes: 9, contentType: 'audio/ogg', language: 'fr' },
		]);
	});
});

describe('roster gating through the real client', () => {
	it('records only people the server lists, and reports the skipped speaker to the server', async () => {
		server.setRoster('s1', [{ user_id: '111', name: 'Alice', avatar_url: null }]);
		const c = client();
		const voice = new FakeVoiceSource();
		const dir = fs.mkdtempSync(path.join(tmp, 'gate-'));
		const clock = { t: 5_000_000 };
		const rec = new SessionRecorder({
			sessionId: 's1',
			guildId: 'g1',
			channelId: 'c1',
			dir,
			voice,
			client: c,
			getRoster: () => c.roster('s1'),
			now: () => clock.t,
			tickMs: 0,
			rosterRefreshMs: 0,
			log: silentLogger(),
		});
		await rec.start();
		voice.speaking('111');
		clock.t += 3000; // past the refetch throttle
		voice.speaking('666');
		await new Promise((r) => setTimeout(r, 50));
		expect(server.rosterFetches).toBeGreaterThanOrEqual(2);
		expect([...voice.subscribed]).toEqual(['111']);
		clock.t += 1000;
		await rec.stop();
		const types = server.eventsFor('s1').map((e: any) => `${e.type}:${e.user_id ?? ''}`);
		expect(types).toEqual(
			expect.arrayContaining([
				'agent_joined:',
				'speaker_started:111',
				'speaker_skipped:666',
				'recording_stopped:',
				'agent_left:',
			])
		);
		expect(c.pending).toBe(0);
	});

	it('keeps recording through a server outage and delivers the events afterwards', async () => {
		server.setRoster('s1', [{ user_id: '111', name: 'Alice' }]);
		const queuePath = path.join(tmp, 'queue-b', 'queue.jsonl');
		const c = client({ queuePath, retries: 0 });
		const voice = new FakeVoiceSource();
		const dir = fs.mkdtempSync(path.join(tmp, 'outage-'));
		const clock = { t: 9_000_000 };
		const rec = new SessionRecorder({
			sessionId: 's1',
			guildId: 'g1',
			channelId: 'c1',
			dir,
			voice,
			client: c,
			getRoster: () => c.roster('s1'),
			now: () => clock.t,
			tickMs: 0,
			rosterRefreshMs: 0,
			log: silentLogger(),
		});
		await rec.start();
		voice.speaking('111');
		await new Promise((r) => setTimeout(r, 20));
		server.down = true; // the server dies mid-session
		voice.talk('111', { at: clock.t + 100, ms: 400 });
		clock.t += 2000;
		const manifest = await rec.stop();
		expect(manifest.speakers[0].intervals).toEqual([[100, 500]]);
		expect(c.pending).toBeGreaterThan(0);
		server.down = false;
		await c.flush();
		expect(c.pending).toBe(0);
		expect(server.eventsFor('s1').map((e: any) => e.type)).toContain('recording_stopped');
	});
});
