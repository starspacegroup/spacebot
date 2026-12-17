import { describe, expect, it, vi, afterEach } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { ServerClient } from '../../scripts/recorder-agent/lib/client.mjs';
import { createAgent, listArtifacts, listEvents, listJobs } from '../lib/db/recorder.js';
import {
	addVersion,
	createRelease,
	getRelease,
	getSettings,
	saveSettings,
	setRooms,
} from '../lib/db/releases.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import { beginSession, signRelease, type Ctx } from '../lib/server/release-service.js';
import * as poll from '../routes/api/recorder/agent/poll/+server.js';
import * as status from '../routes/api/recorder/agent/jobs/[id]/status/+server.js';
import * as roster from '../routes/api/recorder/agent/sessions/[sid]/roster/+server.js';
import * as events from '../routes/api/recorder/agent/sessions/[sid]/events/+server.js';
import * as artifacts from '../routes/api/recorder/agent/sessions/[sid]/artifacts/+server.js';
import { setUsageAccount } from '../lib/db/usage.js';
import * as transcribe from '../routes/api/recorder/agent/sessions/[sid]/transcribe/+server.js';

// The recording agent's real client talks to the real route handlers over a stubbed fetch.
const G = '900000000000000001';
const HOST = '111111111111111111';
const GUEST = '222222222222222222';
const MAIN = '555555555555555555';
const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };

const routes: [RegExp, any][] = [
	[/^\/api\/recorder\/agent\/poll$/, poll],
	[/^\/api\/recorder\/agent\/jobs\/([^/]+)\/status$/, status],
	[/^\/api\/recorder\/agent\/sessions\/([^/]+)\/roster$/, roster],
	[/^\/api\/recorder\/agent\/sessions\/([^/]+)\/events$/, events],
	[/^\/api\/recorder\/agent\/sessions\/([^/]+)\/artifacts$/, artifacts],
	[/^\/api\/recorder\/agent\/sessions\/([^/]+)\/transcribe$/, transcribe],
];

function stubFetch(db: any, env: Record<string, string> = {}) {
	return async (input: any, init: any = {}) => {
		const url = new URL(String(input?.url ?? input));
		for (const [re, mod] of routes) {
			const m = re.exec(url.pathname);
			if (!m) continue;
			const request = new Request(url, init);
			const params = { id: m[1], sid: m[1] };
			const fn = mod[(init.method ?? 'GET').toUpperCase()];
			return fn({ request, params, url, platform: { env: { DB: db, ...env } } });
		}
		return new Response('not found', { status: 404 });
	};
}

async function world() {
	const db = d1(
		[
			'migrations/0025_server_plans_and_users.sql',
			'migrations/0127_release_rooms.sql',
			'migrations/0130_release_signature_evidence.sql',
		],
		CUT
	);
	await saveSettings(db, { ...(await getSettings(db, G)), enabled: true });
	const parsed: any = checkRelease({
		...DEFAULT_RELEASE,
		name: 'Show',
		coversRecording: true,
		recordMode: 'per_session',
	});
	const made: any = await createRelease(db, G, parsed.value, HOST);
	const agent: any = await createAgent(db, G, 'Studio PC', HOST);
	await db
		.prepare('UPDATE releases SET record_agent_id = ? WHERE id = ?')
		.bind(agent.agent.id, made.id)
		.run();
	const release = (await getRelease(db, G, made.id))!;
	await addVersion(
		db,
		release,
		{ text: 'Terms of the show, the first text.', clauses: [] },
		HOST
	);
	await setRooms(db, release, [{ channelId: MAIN, kind: 'main' }]);
	const rest: any = {
		members: { addRole: async () => {} },
		roles: { create: async () => ({ id: '800000000000000001' }) },
		channels: { send: async () => ({ id: '1' }), setVoiceStatus: async () => {} },
	};
	const ctx: Ctx = { db, rest, origin: 'https://example.test' };
	await signRelease(ctx, release, GUEST, [], {}, 'discord');
	const client = new ServerClient({
		baseUrl: 'https://example.test',
		token: agent.token,
		fetch: stubFetch(db) as any,
		retries: 0,
		sleep: async () => {},
	});
	return { db, ctx, release: (await getRelease(db, G, made.id))!, client, agent };
}

describe('the recording agent client against the real routes', () => {
	it('polls for a start job, learns the roster, and reports back', async () => {
		const { db, ctx, release, client } = await world();
		const began: any = await beginSession(ctx, release, HOST, 'Episode 1');
		expect(began.recording).toBe(true);

		const first: any = await client.poll();
		expect(first.agent.name).toBe('Studio PC');
		expect(first.jobs).toHaveLength(1);
		const job = first.jobs[0];
		expect(job).toMatchObject({
			type: 'start',
			channel_id: MAIN,
			title: 'Episode 1',
			guild_id: G,
		});
		expect(job.settings.outputs).toBeDefined();
		expect(((await client.poll()) as any).jobs).toEqual([]);

		const ros: any = await client.roster(String(job.session_id));
		expect(ros.users.map((u: any) => u.user_id)).toEqual([GUEST]);

		client.queueStatus(job.id, 'running');
		client.queueEvent(String(job.session_id), { type: 'recording_started' });
		client.queueEvent(String(job.session_id), {
			type: 'speaker_skipped',
			user_id: HOST,
			detail: 'not signed',
		});
		client.queueArtifacts(String(job.session_id), [
			{ name: 'show.mp4', bytes: 1000, kind: 'video' },
		]);
		await client.flush();

		expect((await listEvents(db, job.session_id)).map((e) => e.type)).toEqual([
			'recording_started',
			'speaker_skipped',
		]);
		expect((await listArtifacts(db, job.session_id)).map((a) => a.name)).toEqual(['show.mp4']);
		expect((await listJobs(db, G, job.session_id))[0].status).toBe('running');
	});

	it("is refused with a wrong token, and cannot reach another agent's session", async () => {
		const { db, client, ctx, release, agent } = await world();
		const bad = new ServerClient({
			baseUrl: 'https://example.test',
			token: 'sbra_' + 'x'.repeat(43),
			fetch: stubFetch(db) as any,
			retries: 0,
			sleep: async () => {},
		});
		await expect(bad.poll()).rejects.toMatchObject({ status: 401 });
		const began: any = await beginSession(ctx, release, HOST, 'E');
		const other: any = await createAgent(db, G, 'Other PC', HOST);
		const intruder = new ServerClient({
			baseUrl: 'https://example.test',
			token: other.token,
			fetch: stubFetch(db) as any,
			retries: 0,
			sleep: async () => {},
		});
		await expect(intruder.roster(String(began.session.id))).rejects.toMatchObject({
			status: 404,
		});
		expect(agent.ok).toBe(true);
		await expect(client.roster('999999')).rejects.toMatchObject({ status: 404 });
	});

	it('gives an empty roster when the release does not cover recording', async () => {
		const { db, ctx, release, client } = await world();
		await db.prepare('UPDATE releases SET covers_recording = 0').run();
		const began: any = await beginSession(
			ctx,
			(await getRelease(db, G, release.id))!,
			HOST,
			'E'
		);
		const sid = String(began.session.id);
		// A session of an uncovered release makes no job, but the route still must not list anyone.
		expect(((await client.roster(sid)) as any).users).toEqual([]);
	});

	it('refuses hosted transcription unless the release chose it', async () => {
		const { ctx, release, client } = await world();
		const began: any = await beginSession(ctx, release, HOST, 'E');
		await expect(
			client.transcribeChunk(String(began.session.id), Buffer.from('x'), {
				language: 'en',
				contentType: 'audio/ogg',
			})
		).rejects.toMatchObject({ status: 403 });
	});
});

describe('hosted transcription is metered, needs no plan, and stops at the cap', () => {
	afterEach(() => vi.unstubAllGlobals());

	const hosted = async (account?: { enabled?: boolean; capMicros?: number }) => {
		const w = await world();
		await w.db.prepare(`UPDATE releases SET transcribe_provider = 'spacebot'`).run();
		if (account) await setUsageAccount(w.db, G, account);
		const began: any = await beginSession(
			w.ctx,
			(await getRelease(w.db, G, w.release.id))!,
			HOST,
			'E'
		);
		const client = new ServerClient({
			baseUrl: 'https://example.test',
			token: w.agent.token,
			fetch: stubFetch(w.db, {
				CLOUDFLARE_ACCOUNT_ID: 'acc',
				CLOUDFLARE_AI_TOKEN: 'tok',
			}) as any,
			retries: 0,
			sleep: async () => {},
		});
		return { ...w, client, sid: String(began.session.id) };
	};
	const send = (c: ServerClient, sid: string) =>
		c.transcribeChunk(sid, Buffer.from('audio'), { language: 'en', contentType: 'audio/ogg' });

	it('is refused until the server can pay, and never calls the model', async () => {
		const { client, sid } = await hosted();
		const spy = vi.fn();
		vi.stubGlobal('fetch', spy);
		await expect(send(client, sid)).rejects.toMatchObject({ status: 402 });
		expect(spy).not.toHaveBeenCalled();
	});

	it('a server on the free plan can use it once switched on: there is no plan check', async () => {
		const { client, sid } = await hosted({ enabled: true });
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({ result: { text: 'x', words: [{ word: 'x', start: 0, end: 1 }] } })
			)
		);
		await expect(send(client, sid)).resolves.toBeTruthy();
	});

	it('is refused once the month cap is spent', async () => {
		const { client, sid, db } = await hosted({ enabled: true, capMicros: 1000 });
		await db
			.prepare(
				`INSERT INTO usage_events (guild_id, kind, quantity, unit, cost_micros, price_micros, created_at)
				 VALUES (?, 'transcription', 2, 'audio minute', 1000, 1200, ?)`
			)
			.bind(G, Math.floor(Date.now() / 1000))
			.run();
		await expect(send(client, sid)).rejects.toMatchObject({ status: 402 });
	});

	it('runs when switched on and records our cost and the price with 20% on top', async () => {
		const { client, sid, db } = await hosted({ enabled: true });
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({
					result: {
						text: 'hi there',
						words: [
							{ word: 'hi', start: 0, end: 1 },
							{ word: 'there', start: 1, end: 2 },
						],
						transcription_info: { duration: 120 },
					},
				})
			)
		);
		const out: any = await send(client, sid);
		expect(out.words).toHaveLength(2);
		const row = await db.prepare('SELECT * FROM usage_events').first();
		expect(row).toMatchObject({
			guild_id: G,
			kind: 'transcription',
			unit: 'audio minute',
			ref: `session:${sid}`,
		});
		expect(row.quantity).toBe(2);
		expect(row.cost_micros).toBe(1000);
		expect(row.price_micros).toBe(1200);
	});
});
