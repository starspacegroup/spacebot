/**
 * YouTube publishing against a FAKE Google. Nothing here talks to Google: every Google call goes
 * to `fakeGoogle`, which records what it was sent. The database is the real schema.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { createCookieJar } from './helpers/cookie-jar.js';
import { createAgent, addArtifacts, addEvents } from '../lib/db/recorder.js';
import { audit, createRelease, getRelease, getSession, listAudit } from '../lib/db/releases.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import {
	listConnections,
	listUploads,
	getUpload,
	getYoutubeSettings,
	saveYoutubeSettings,
	loadThumb,
	saveThumb,
	pendingFor,
	applyAgentStatus,
} from '../lib/db/youtube.js';
import { approveUpload, autoApprove, youtubeEnv } from '../lib/server/youtube-service.js';
import { DEFAULT_YOUTUBE, normalizeYoutubeSettings } from '../lib/youtube/settings.js';
import { YOUTUBE_SCOPE } from '../lib/youtube/google.js';
import { challengeOf } from '../lib/youtube/oauth-state.js';
import * as callback from '../routes/api/youtube/callback/+server.js';
import * as tokenRoute from '../routes/api/recorder/agent/youtube/token/+server.js';
import * as pendingRoute from '../routes/api/recorder/agent/youtube/pending/+server.js';
import * as statusRoute from '../routes/api/recorder/agent/youtube/uploads/[id]/status/+server.js';
import * as thumbRoute from '../routes/api/recorder/agent/youtube/uploads/[id]/thumbnail/+server.js';
import * as artifactsRoute from '../routes/api/recorder/agent/sessions/[sid]/artifacts/+server.js';
import { actions } from '../routes/admin/[serverId]/releases/youtube/+page.server.js';

const G = '900000000000000001';
const OTHER_G = '900000000000000002';
const ADMIN = '111111111111111111';
const STRANGER = '333333333333333333';
const GUEST = '222222222222222222';
const ORIGIN = 'https://spacebot.test';
const SECRET = 'a-session-secret-that-is-long-enough-1234';
const KEY = Buffer.alloc(32, 7).toString('base64');
const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };

// ---- A fake Google ----------------------------------------------------------------------

type Call = { method: string; url: URL; body: any; auth: string | null };
function fakeGoogle() {
	const calls: Call[] = [];
	const g = {
		calls,
		refreshes: 0,
		invalidGrant: false,
		noChannels: false,
		scope: YOUTUBE_SCOPE,
		omitRefresh: false,
		channel: {
			id: 'UC_fake_channel_1',
			snippet: {
				title: 'Fake Channel',
				customUrl: '@fakechannel',
				thumbnails: { default: { url: 'https://img.test/a.png' } },
			},
		},
		video: {
			id: 'vid12345678',
			snippet: {
				title: 'Old',
				description: 'old',
				tags: ['a'],
				categoryId: '22',
				defaultLanguage: 'en',
				channelId: 'x',
				publishedAt: 'x',
				thumbnails: {},
			},
			status: {
				privacyStatus: 'private',
				embeddable: true,
				publicStatsViewable: false,
				license: 'youtube',
				selfDeclaredMadeForKids: false,
				madeForKids: false,
				uploadStatus: 'processed',
			},
		},
		count: (re: RegExp) => calls.filter((c) => re.test(`${c.method} ${c.url.pathname}`)).length,
		last: (re: RegExp) =>
			[...calls].reverse().find((c) => re.test(`${c.method} ${c.url.pathname}`)),
		fetch: async (input: any, init: any = {}): Promise<Response> => {
			const url = new URL(String(input?.url ?? input));
			const method = String(init.method ?? 'GET').toUpperCase();
			let body: any = init.body;
			if (body instanceof URLSearchParams) body = Object.fromEntries(body);
			else if (typeof body === 'string') {
				try {
					body = JSON.parse(body);
				} catch {
					// left as text
				}
			}
			const auth = new Headers(init.headers).get('Authorization');
			calls.push({ method, url, body, auth });
			const json = (o: unknown, status = 200) => Response.json(o, { status });
			if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
				if (body.grant_type === 'authorization_code') {
					return json({
						access_token: 'ya29.fake-access-code',
						...(g.omitRefresh ? {} : { refresh_token: '1//fake-refresh-token-AAAA' }),
						expires_in: 3600,
						scope: g.scope,
					});
				}
				g.refreshes++;
				if (g.invalidGrant)
					return json(
						{
							error: 'invalid_grant',
							error_description: 'Token has been expired or revoked.',
						},
						400
					);
				return json({
					access_token: `ya29.fake-access-refresh-${g.refreshes}`,
					expires_in: 3600,
					scope: g.scope,
				});
			}
			if (url.host === 'oauth2.googleapis.com' && url.pathname === '/revoke') return json({});
			if (url.pathname === '/youtube/v3/channels')
				return json({ items: g.noChannels ? [] : [g.channel] });
			if (url.pathname === '/youtube/v3/playlists' && method === 'GET')
				return json({ items: [{ id: 'PLfake1', snippet: { title: 'Season 1' } }] });
			if (url.pathname === '/youtube/v3/playlists' && method === 'POST')
				return json({ id: 'PLnew1', snippet: { title: body.snippet.title } });
			if (url.pathname === '/youtube/v3/playlistItems') return json({ id: 'item1' });
			if (url.pathname === '/youtube/v3/videos' && method === 'GET')
				return json({ items: [structuredClone(g.video)] });
			if (url.pathname === '/youtube/v3/videos' && method === 'PUT')
				return json({ id: g.video.id });
			if (url.pathname === '/youtube/v3/videos' && method === 'DELETE')
				return new Response(null, { status: 204 });
			return json({ error: { code: 404, message: 'not found' } }, 404);
		},
	};
	return g;
}

// ---- A world with a release, an agent, a recorded session and a connected channel ----------

async function world(opts: { connect?: boolean } = {}) {
	const db = d1(
		[
			'migrations/0025_server_plans_and_users.sql',
			'migrations/0127_release_rooms.sql',
			'migrations/0128_release_signature_evidence.sql',
		],
		CUT
	);
	const parsed: any = checkRelease({
		...DEFAULT_RELEASE,
		name: 'Show',
		coversRecording: true,
		recordMode: 'per_session',
	});
	const made: any = await createRelease(db, G, parsed.value, ADMIN);
	const agent: any = await createAgent(db, G, 'Studio PC', ADMIN);
	await db
		.prepare('UPDATE releases SET record_agent_id = ? WHERE id = ?')
		.bind(agent.agent.id, made.id)
		.run();
	const res = await db
		.prepare(
			'INSERT INTO release_sessions (release_id, guild_id, title, started_at, ended_at, record) VALUES (?, ?, ?, ?, ?, 1)'
		)
		.bind(made.id, G, 'Episode 1', 1_800_000_000, 1_800_000_000 + 3725)
		.run();
	const sessionId = Number(res.meta.last_row_id);
	await addArtifacts(db, G, sessionId, [
		{ name: 'video-16x9.mp4', bytes: 1000, kind: 'video16x9' },
		{ name: 'video-9x16.mp4', bytes: 900, kind: 'video9x16' },
		{ name: 'audio-mix.mp3', bytes: 100, kind: 'audio' },
		{ name: 'captions.srt', bytes: 10, kind: 'captions' },
	]);
	await addEvents(db, G, sessionId, [
		{ type: 'speaker_started', userId: GUEST },
		{ type: 'speaker_skipped', userId: STRANGER },
	]);
	const google = fakeGoogle();
	const env = {
		DB: db,
		SESSION_SECRET: SECRET,
		GOOGLE_CLIENT_ID: 'client-id',
		GOOGLE_CLIENT_SECRET: 'client-secret',
		YOUTUBE_TOKEN_KEY: KEY,
		ADMIN_USER_IDS: ADMIN,
	};
	const w = {
		db,
		google,
		env,
		release: (await getRelease(db, G, made.id))!,
		agent,
		agentToken: agent.token as string,
		sessionId,
	};
	if (opts.connect !== false) await connect(w);
	return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** Walk the real flow: the connect action sends to Google, Google sends back to the callback. */
async function connect(w: World, over: { error?: string; uid?: string } = {}) {
	const jar = createCookieJar({ discord_user_id: ADMIN, discord_access_token: 'tok' });
	let go: any;
	try {
		await (actions as any).connect(adminEvent(w, jar));
	} catch (e) {
		go = e;
	}
	const auth = new URL(go.location);
	const verifier = (jar as any).written.get('yt_pkce').value as string;
	const q = new URLSearchParams({
		state: auth.searchParams.get('state')!,
		...(over.error ? { error: over.error } : { code: 'the-auth-code' }),
	});
	const cb = createCookieJar({
		discord_user_id: over.uid ?? ADMIN,
		discord_access_token: 'tok',
		yt_pkce: verifier,
	});
	const out = await callback
		.GET({
			url: new URL(`${ORIGIN}/api/youtube/callback?${q}`),
			cookies: cb,
			platform: { env: w.env },
			fetch: w.google.fetch,
		} as any)
		.catch((e: any) => e);
	return { auth, verifier, jar, out, cb };
}

function adminEvent(
	w: World,
	jar: any,
	form: Record<string, string | string[]> = {},
	serverId = G,
	extra: any = {}
) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(form))
		for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
	return {
		cookies: jar,
		platform: { env: w.env },
		params: { serverId },
		url: new URL(`${ORIGIN}/admin/${serverId}/releases/youtube`),
		request: new Request(`${ORIGIN}/admin/${serverId}/releases/youtube`, {
			method: 'POST',
			body: fd,
		}),
		fetch: w.google.fetch,
		...extra,
	};
}
const admin = () => createCookieJar({ discord_user_id: ADMIN, discord_access_token: 'tok' });

const agentReq = (
	w: World,
	path: string,
	body?: unknown,
	method = body === undefined ? 'GET' : 'POST',
	token = w.agentToken
) =>
	new Request(`${ORIGIN}${path}`, {
		method,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
const callRoute = (mod: any, w: World, req: Request, params: any = {}, extra: any = {}) =>
	mod[req.method]({
		request: req,
		params,
		url: new URL(req.url),
		platform: { env: w.env },
		fetch: w.google.fetch,
		...extra,
	});

const publishForm = (w: World, over: Record<string, string | string[]> = {}) => ({
	sessionId: String(w.sessionId),
	titleTemplate: '{title} on {server}',
	descriptionTemplate: 'With {speakers}. {duration}. {release_url}',
	madeForKids: 'no',
	privacy: 'private',
	categoryId: '22',
	license: 'youtube',
	outputs: ['video16x9'],
	thumbnailMode: 'none',
	thumbnailSecond: '5',
	embeddable: 'on',
	publicStats: 'on',
	captions: 'on',
	captionLanguage: 'en',
	captionName: 'English',
	...over,
});

beforeEach(() => {
	// A stranger belongs to no server (Discord lookup in requireFullAdmin).
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: any) =>
			/\/users\/@me\/guilds/.test(String(input?.url ?? input))
				? Response.json([])
				: Response.json({})
		)
	);
});
afterEach(() => vi.unstubAllGlobals());

// ---- Environment ------------------------------------------------------------------------

describe('the three secrets', () => {
	it('says which are missing and never throws', () => {
		expect(youtubeEnv({ env: {} }, ORIGIN)).toEqual({
			ok: false,
			missing: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'YOUTUBE_TOKEN_KEY'],
		});
		const bad = youtubeEnv(
			{
				env: {
					GOOGLE_CLIENT_ID: 'a',
					GOOGLE_CLIENT_SECRET: 'b',
					YOUTUBE_TOKEN_KEY: 'too-short',
				},
			},
			ORIGIN
		);
		expect(bad).toEqual({ ok: false, missing: ['YOUTUBE_TOKEN_KEY'] });
		const ok: any = youtubeEnv(
			{ env: { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', YOUTUBE_TOKEN_KEY: KEY } },
			ORIGIN
		);
		expect(ok.google.redirectUri).toBe(`${ORIGIN}/api/youtube/callback`);
	});
});

// ---- Connecting -------------------------------------------------------------------------

describe('connecting a channel', () => {
	it('sends the admin to Google with PKCE, offline access and one scope', async () => {
		const w = await world({ connect: false });
		const { auth, verifier, jar } = await connect(w).then(async (r) => r);
		expect(auth.origin + auth.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		const p = auth.searchParams;
		expect(p.get('response_type')).toBe('code');
		expect(p.get('scope')).toBe(YOUTUBE_SCOPE);
		expect(p.get('access_type')).toBe('offline');
		expect(p.get('prompt')).toBe('consent');
		expect(p.get('include_granted_scopes')).toBe('false');
		expect(p.get('code_challenge_method')).toBe('S256');
		expect(p.get('redirect_uri')).toBe(`${ORIGIN}/api/youtube/callback`);
		expect(p.get('code_challenge')).toBe(await challengeOf(verifier));
		// The verifier is only in an HttpOnly cookie, never in the URL Google sees.
		expect(auth.toString()).not.toContain(verifier);
		const cookie = (jar as any).written.get('yt_pkce');
		expect(cookie.options).toMatchObject({
			httpOnly: true,
			sameSite: 'lax',
			path: '/api/youtube',
		});
	});

	it('happy path: stores the channel, encrypts the tokens, audits, and redirects with no secret in the URL', async () => {
		const w = await world({ connect: false });
		const r = await connect(w);
		expect(r.out.status).toBe(303);
		expect(r.out.location).toBe(`/admin/${G}/releases/youtube?connected=1`);
		const tokenCall = w.google.last(/POST \/token/)!;
		expect(tokenCall.body).toMatchObject({
			grant_type: 'authorization_code',
			code: 'the-auth-code',
			code_verifier: r.verifier,
			client_id: 'client-id',
			redirect_uri: `${ORIGIN}/api/youtube/callback`,
		});
		const [c] = await listConnections(w.db, G);
		expect(c).toMatchObject({
			channelId: 'UC_fake_channel_1',
			channelTitle: 'Fake Channel',
			channelUrl: '@fakechannel',
			isDefault: true,
			status: 'active',
			scopes: [YOUTUBE_SCOPE],
		});
		// The stored columns are ciphertext, not the token.
		const raw: any = w.db.raw.prepare('SELECT * FROM youtube_connections').get();
		expect(raw.refresh_token_enc).toMatch(/^v1\./);
		expect(raw.access_token_enc).toMatch(/^v1\./);
		expect(JSON.stringify(raw)).not.toContain('fake-refresh-token');
		expect(JSON.stringify(raw)).not.toContain('fake-access');
		expect(Object.keys(c)).not.toContain('refreshToken');
		expect((await listAudit(w.db, G)).map((a) => a.action)).toContain('youtube_connected');
		expect(JSON.stringify(await listAudit(w.db, G))).not.toContain('fake-refresh');
	});

	it('a second connect for the same channel replaces the tokens and keeps the default', async () => {
		const w = await world();
		await connect(w);
		const list = await listConnections(w.db, G);
		expect(list).toHaveLength(1);
		expect(list[0].isDefault).toBe(true);
	});

	it('refuses a state from another admin, a forged one, or without the PKCE cookie, and never calls Google', async () => {
		const w = await world({ connect: false });
		const other = await connect(w, { uid: STRANGER });
		expect(other.out.location).toBe('/admin');
		const forged = createCookieJar({
			discord_user_id: ADMIN,
			discord_access_token: 'tok',
			yt_pkce: 'whatever',
		});
		const bad = await callback
			.GET({
				url: new URL(`${ORIGIN}/api/youtube/callback?state=yt1.e30.AAAA&code=x`),
				cookies: forged,
				platform: { env: w.env },
				fetch: w.google.fetch,
			} as any)
			.catch((e: any) => e);
		expect(bad.location).toBe('/admin');
		const nocookie = await connect(w);
		const state = nocookie.auth.searchParams.get('state')!;
		const none = createCookieJar({ discord_user_id: ADMIN, discord_access_token: 'tok' });
		const r3 = await callback
			.GET({
				url: new URL(`${ORIGIN}/api/youtube/callback?state=${state}&code=x`),
				cookies: none,
				platform: { env: w.env },
				fetch: w.google.fetch,
			} as any)
			.catch((e: any) => e);
		expect(r3.location).toBe('/admin');
		// A state signed for one browser does not work with another browser's verifier.
		const swapped = createCookieJar({
			discord_user_id: ADMIN,
			discord_access_token: 'tok',
			yt_pkce: 'a-different-verifier-from-another-browser-0000',
		});
		const r4 = await callback
			.GET({
				url: new URL(`${ORIGIN}/api/youtube/callback?state=${state}&code=x`),
				cookies: swapped,
				platform: { env: w.env },
				fetch: w.google.fetch,
			} as any)
			.catch((e: any) => e);
		expect(r4.location).toBe('/admin');
		expect(w.google.count(/POST \/token/)).toBe(1); // only the one from the happy connect above
		expect(await listConnections(w.db, G)).toHaveLength(1);
	});

	it('error path: the admin said no at Google', async () => {
		const w = await world({ connect: false });
		const r = await connect(w, { error: 'access_denied' });
		expect(r.out.location).toBe(`/admin/${G}/releases/youtube?error=denied`);
		expect(await listConnections(w.db, G)).toHaveLength(0);
		expect(w.google.count(/POST \/token/)).toBe(0);
	});

	it('error path: the YouTube permission was unticked, so the token is revoked and nothing is stored', async () => {
		const w = await world({ connect: false });
		w.google.scope = 'openid email';
		const r = await connect(w);
		expect(r.out.location).toContain('error=scope');
		expect(w.google.count(/POST \/revoke/)).toBe(1);
		expect(await listConnections(w.db, G)).toHaveLength(0);
	});

	it('error path: no refresh token, or no channel on the account', async () => {
		const w = await world({ connect: false });
		w.google.omitRefresh = true;
		expect((await connect(w)).out.location).toContain('error=noRefresh');
		w.google.omitRefresh = false;
		w.google.noChannels = true;
		expect((await connect(w)).out.location).toContain('error=noChannel');
		expect(w.google.count(/POST \/revoke/)).toBe(2);
		expect(await listConnections(w.db, G)).toHaveLength(0);
	});

	it('error path: Google refuses the code', async () => {
		const w = await world({ connect: false });
		const orig = w.google.fetch;
		w.google.fetch = async (i: any, init: any) =>
			String(i).includes('/token')
				? Response.json({ error: 'invalid_grant' }, { status: 400 })
				: orig(i, init);
		expect((await connect(w)).out.location).toContain('error=exchange');
	});

	it('error path: not configured on this SpaceBot', async () => {
		const w = await world({ connect: false });
		const r = await connect(w);
		await w.db.prepare('DELETE FROM youtube_connections').run();
		w.env.GOOGLE_CLIENT_SECRET = '';
		const jar = createCookieJar({
			discord_user_id: ADMIN,
			discord_access_token: 'tok',
			yt_pkce: r.verifier,
		});
		const out = await callback
			.GET({
				url: new URL(
					`${ORIGIN}/api/youtube/callback?state=${r.auth.searchParams.get('state')}&code=x`
				),
				cookies: jar,
				platform: { env: w.env },
				fetch: w.google.fetch,
			} as any)
			.catch((e: any) => e);
		expect(out.location).toContain('error=notConfigured');
		const act: any = await (actions as any).connect(adminEvent(w, admin()));
		expect(act.status).toBe(503);
	});

	it('a signed-in person who is not a full administrator of the server cannot finish a connection', async () => {
		const w = await world({ connect: false });
		// The state is made for ADMIN; a stranger with the same cookies cannot complete it.
		const r = await connect(w);
		const jar = createCookieJar({
			discord_user_id: STRANGER,
			discord_access_token: 'other',
			yt_pkce: r.verifier,
		});
		const out = await callback
			.GET({
				url: new URL(
					`${ORIGIN}/api/youtube/callback?state=${r.auth.searchParams.get('state')}&code=x`
				),
				cookies: jar,
				platform: { env: w.env },
				fetch: w.google.fetch,
			} as any)
			.catch((e: any) => e);
		expect(out.location).toBe('/admin');
	});
});

// ---- Approving an upload ----------------------------------------------------------------

const settingsFor = (over: any = {}) =>
	normalizeYoutubeSettings({
		...DEFAULT_YOUTUBE,
		titleTemplate: '{title} - {server} ({date})',
		...over,
	});

describe('approving an upload', () => {
	async function ctx(w: World) {
		return { release: w.release, session: (await getSession(w.db, w.sessionId))! };
	}

	it('fills the title and description from the session and who spoke, and writes an audit row', async () => {
		const w = await world();
		const { release, session } = await ctx(w);
		const r: any = await approveUpload({
			db: w.db,
			origin: ORIGIN,
			guildId: G,
			guildName: 'Star Space',
			release,
			session,
			output: 'video16x9',
			settings: settingsFor({
				descriptionTemplate: '{speakers} / {duration} / {release_url}',
			}),
			actorId: ADMIN,
		});
		expect(r.ok).toBe(true);
		const u = (await getUpload(w.db, G, r.id))!;
		expect(u.status).toBe('approved');
		expect(u.title).toBe('Episode 1 - Star Space (2027-01-15)');
		// The person the agent skipped is not named; the one it recorded is (by id: no name cache here).
		expect(u.description).toBe(`${GUEST} / 1:02:05 / ${ORIGIN}/sign/${G}/${release.id}`);
		expect(u.agentId).toBe(w.agent.agent.id);
		expect((await listAudit(w.db, G)).map((a) => a.action)).toContain(
			'youtube_publish_approved'
		);
	});

	it('refuses: an output with no video, no connected channel, a duplicate, and a past schedule', async () => {
		const w = await world();
		const { release, session } = await ctx(w);
		const base = { db: w.db, origin: ORIGIN, guildId: G, release, session, actorId: ADMIN };
		await w.db.prepare("DELETE FROM recorder_artifacts WHERE kind = 'video9x16'").run();
		expect(
			await approveUpload({ ...base, output: 'video9x16', settings: settingsFor() })
		).toEqual({ ok: false, error: 'noVideo' });
		const first: any = await approveUpload({
			...base,
			output: 'video16x9',
			settings: settingsFor(),
		});
		expect(first.ok).toBe(true);
		expect(
			await approveUpload({ ...base, output: 'video16x9', settings: settingsFor() })
		).toEqual({ ok: false, error: 'duplicate' });
		const past = new Date(Date.now() - 86_400_000).toISOString();
		await w.db.prepare("UPDATE youtube_uploads SET status = 'cancelled'").run();
		expect(
			await approveUpload({
				...base,
				output: 'video16x9',
				settings: { ...settingsFor(), publishAt: past },
			})
		).toEqual({ ok: false, error: 'publishAtPast' });
		await w.db.prepare('DELETE FROM youtube_connections').run();
		expect(
			await approveUpload({ ...base, output: 'video16x9', settings: settingsFor() })
		).toEqual({ ok: false, error: 'noChannel' });
	});

	it('refuses when the release has no agent, and when the channel needs reconnecting', async () => {
		const w = await world();
		const { release, session } = await ctx(w);
		expect(
			await approveUpload({
				db: w.db,
				origin: ORIGIN,
				guildId: G,
				release: { ...release, recordAgentId: null },
				session,
				output: 'video16x9',
				settings: settingsFor(),
				actorId: ADMIN,
			})
		).toEqual({ ok: false, error: 'noAgent' });
		await w.db.prepare("UPDATE youtube_connections SET status = 'needs_reconnect'").run();
		expect(
			await approveUpload({
				db: w.db,
				origin: ORIGIN,
				guildId: G,
				release,
				session,
				output: 'video16x9',
				settings: settingsFor(),
				actorId: ADMIN,
			})
		).toEqual({ ok: false, error: 'noChannel' });
	});

	it('rate limits a server and caps its queue', async () => {
		const w = await world();
		const { release, session } = await ctx(w);
		const base = { db: w.db, origin: ORIGIN, guildId: G, release, session, actorId: ADMIN };
		const now = Math.floor(Date.now() / 1000);
		for (let i = 0; i < 20; i++)
			await w.db
				.prepare(
					"INSERT INTO youtube_uploads (guild_id, release_id, session_id, connection_id, output, status, created_at, updated_at) VALUES (?, 1, ?, 1, 'x', 'approved', ?, ?)"
				)
				.bind(G, 1000 + i, now, now)
				.run();
		expect(
			await approveUpload({ ...base, output: 'video16x9', settings: settingsFor() })
		).toEqual({ ok: false, error: 'queueFull' });
		await w.db.prepare("UPDATE youtube_uploads SET status = 'done'").run();
		for (let i = 0; i < 10; i++)
			await w.db
				.prepare(
					"INSERT INTO youtube_uploads (guild_id, release_id, session_id, connection_id, output, status, created_at, updated_at) VALUES (?, 1, ?, 1, 'x', 'done', ?, ?)"
				)
				.bind(G, 2000 + i, now, now)
				.run();
		expect(
			await approveUpload({ ...base, output: 'video16x9', settings: settingsFor() })
		).toEqual({ ok: false, error: 'rateLimited' });
	});
});

describe('automatic upload', () => {
	it('does nothing while the switch is off, and approves the default outputs when it is on', async () => {
		const w = await world();
		expect(await autoApprove(w.db, ORIGIN, w.sessionId)).toEqual([]);
		await saveYoutubeSettings(
			w.db,
			G,
			settingsFor({ outputs: ['video16x9', 'video9x16'], privacy: 'private' }),
			true
		);
		const ids = await autoApprove(w.db, ORIGIN, w.sessionId);
		expect(ids).toHaveLength(2);
		// Running it again (the agent's report was resent) queues nothing new.
		expect(await autoApprove(w.db, ORIGIN, w.sessionId)).toEqual([]);
		const rows = await listUploads(w.db, G);
		expect(rows.every((r) => r.approvedBy === null && r.settings.privacy === 'private')).toBe(
			true
		);
		expect((await listAudit(w.db, G)).map((a) => a.action)).toContain(
			'youtube_publish_auto_approved'
		);
	});

	it('is started by the agent reporting its files', async () => {
		const w = await world();
		await saveYoutubeSettings(w.db, G, settingsFor({ outputs: ['video16x9'] }), true);
		await w.db.prepare('DELETE FROM recorder_artifacts').run();
		const res = await callRoute(
			artifactsRoute,
			w,
			agentReq(w, `/api/recorder/agent/sessions/${w.sessionId}/artifacts`, {
				files: [{ name: 'video-16x9.mp4', bytes: 5, kind: 'video16x9' }],
			}),
			{ sid: String(w.sessionId) }
		);
		expect(res.status).toBe(200);
		expect(await listUploads(w.db, G)).toHaveLength(1);
	});

	it('defaults are off', async () => {
		const w = await world();
		expect((await getYoutubeSettings(w.db, G)).autoUpload).toBe(false);
	});
});

// ---- The agent's routes -----------------------------------------------------------------

async function approved(w: World, over: any = {}, output: any = 'video16x9') {
	const r: any = await approveUpload({
		db: w.db,
		origin: ORIGIN,
		guildId: G,
		guildName: 'Star Space',
		release: w.release,
		session: (await getSession(w.db, w.sessionId))!,
		output,
		settings: settingsFor(over),
		actorId: ADMIN,
	});
	if (!r.ok) throw new Error(r.error);
	return r.id as number;
}

describe('token route', () => {
	const mint = (w: World, id: unknown, token = w.agentToken) =>
		callRoute(
			tokenRoute,
			w,
			agentReq(w, '/api/recorder/agent/youtube/token', { upload_id: id }, 'POST', token)
		);

	it('gives the access token and its expiry, and nothing else', async () => {
		const w = await world();
		const id = await approved(w);
		const res = await mint(w, id);
		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		const body: any = await res.json();
		expect(Object.keys(body).sort()).toEqual(['access_token', 'expires_at', 'expires_in']);
		expect(body.access_token).toMatch(/^ya29\./);
		expect(JSON.stringify(body)).not.toContain('refresh');
	});

	it('uses the cached token, and refreshes five minutes before it expires', async () => {
		const w = await world();
		const id = await approved(w);
		const a: any = await (await mint(w, id)).json();
		const b: any = await (await mint(w, id)).json();
		expect(b.access_token).toBe(a.access_token);
		expect(w.google.refreshes).toBe(0);
		const now = Math.floor(Date.now() / 1000);
		await w.db
			.prepare('UPDATE youtube_connections SET access_expires_at = ?')
			.bind(now + 200)
			.run();
		const c: any = await (await mint(w, id)).json();
		expect(w.google.refreshes).toBe(1);
		expect(c.access_token).not.toBe(a.access_token);
		expect(c.expires_at).toBeGreaterThan(now + 3000);
		// The refresh used the stored refresh token, which only the server ever sees.
		expect(w.google.last(/POST \/token/)!.body).toMatchObject({
			grant_type: 'refresh_token',
			refresh_token: '1//fake-refresh-token-AAAA',
		});
	});

	it("is scoped: another server's upload, another agent's, a missing one and a bad body are all 404", async () => {
		const w = await world();
		const id = await approved(w);
		// An agent of another server.
		const foreign: any = await createAgent(w.db, OTHER_G, 'Their PC', ADMIN);
		expect((await mint(w, id, foreign.token)).status).toBe(404);
		// A second agent of the same server that did not record this release.
		const second: any = await createAgent(w.db, G, 'Other PC', ADMIN);
		expect((await mint(w, id, second.token)).status).toBe(404);
		expect((await mint(w, 9999)).status).toBe(404);
		expect((await mint(w, 'x')).status).toBe(404);
		expect((await mint(w, undefined)).status).toBe(404);
		expect(w.google.count(/POST \/token/)).toBe(1); // only the connect
	});

	it('401 without a valid agent token', async () => {
		const w = await world();
		const id = await approved(w);
		expect((await mint(w, id, 'sbra_' + 'x'.repeat(43))).status).toBe(401);
		const none = await tokenRoute.POST({
			request: new Request(`${ORIGIN}/x`, { method: 'POST', body: '{}' }),
			platform: { env: w.env },
			url: new URL(ORIGIN),
		} as any);
		expect(none.status).toBe(401);
	});

	it('gives nothing for an upload that is cancelled, done, or being cancelled', async () => {
		const w = await world();
		const id = await approved(w);
		await w.db.prepare('UPDATE youtube_uploads SET cancel_requested = 1').run();
		expect((await mint(w, id)).status).toBe(409);
		await w.db
			.prepare("UPDATE youtube_uploads SET cancel_requested = 0, status = 'cancelled'")
			.run();
		expect((await mint(w, id)).status).toBe(409);
		await w.db.prepare("UPDATE youtube_uploads SET status = 'done'").run();
		expect((await mint(w, id)).status).toBe(409);
	});

	it('invalid_grant marks the connection needs_reconnect and says so', async () => {
		const w = await world();
		const id = await approved(w);
		await w.db.prepare('UPDATE youtube_connections SET access_expires_at = 0').run();
		w.google.invalidGrant = true;
		const res = await mint(w, id);
		expect(res.status).toBe(409);
		expect(((await res.json()) as any).code).toBe('needs_reconnect');
		expect((await listConnections(w.db, G))[0].status).toBe('needs_reconnect');
		// Nothing is handed out afterwards without a refresh attempt.
		expect((await mint(w, id)).status).toBe(409);
		expect(w.google.refreshes).toBe(1);
	});

	it('503 when YouTube is not set up', async () => {
		const w = await world();
		const id = await approved(w);
		w.env.YOUTUBE_TOKEN_KEY = '';
		expect((await mint(w, id)).status).toBe(503);
	});
});

describe('pending and status routes', () => {
	const pending = async (w: World, token = w.agentToken) =>
		(await (
			await callRoute(
				pendingRoute,
				w,
				agentReq(w, '/api/recorder/agent/youtube/pending', undefined, 'GET', token)
			)
		).json()) as any;
	const report = (w: World, id: number, body: any, token = w.agentToken) =>
		callRoute(
			statusRoute,
			w,
			agentReq(w, `/api/recorder/agent/youtube/uploads/${id}/status`, body, 'POST', token),
			{ id: String(id) }
		);

	it('lists what a host approved, with the rendered texts and every setting, and no credential', async () => {
		const w = await world();
		const id = await approved(w, {
			tags: ['show', 'live'],
			madeForKids: true,
			privacy: 'unlisted',
			playlistId: 'PLfake1',
			captions: true,
			thumbnailMode: 'frame',
			thumbnailSecond: 9,
		});
		const { uploads } = await pending(w);
		expect(uploads).toHaveLength(1);
		expect(uploads[0]).toMatchObject({
			id,
			session_id: w.sessionId,
			output: 'video16x9',
			title: 'Episode 1 - Star Space (2027-01-15)',
			tags: ['show', 'live'],
			made_for_kids: true,
			privacy: 'unlisted',
			publish_at: null,
			playlist_id: 'PLfake1',
			thumbnail: { mode: 'frame', second: 9, custom: false },
			captions: { enabled: true, language: 'en', name: 'English' },
		});
		expect(JSON.stringify(uploads)).not.toMatch(/token|ya29|secret/i);
	});

	it("does not list another agent's uploads, cancelled ones, or ones being cancelled", async () => {
		const w = await world();
		const id = await approved(w);
		const foreign: any = await createAgent(w.db, OTHER_G, 'Their PC', ADMIN);
		expect((await pending(w, foreign.token)).uploads).toEqual([]);
		await w.db.prepare('UPDATE youtube_uploads SET cancel_requested = 1').run();
		expect((await pending(w)).uploads).toEqual([]);
		await w.db
			.prepare("UPDATE youtube_uploads SET cancel_requested = 0, status = 'cancelled'")
			.run();
		expect((await pending(w)).uploads).toEqual([]);
		expect(await pendingFor(w.db, w.agent.agent.id, G)).toEqual([]);
		expect(id).toBeGreaterThan(0);
	});

	it('offers an upload that went quiet while uploading, but not a fresh one', async () => {
		const w = await world();
		const id = await approved(w);
		await report(w, id, { status: 'uploading' });
		expect((await pending(w)).uploads).toEqual([]);
		await w.db.prepare('UPDATE youtube_uploads SET updated_at = updated_at - 7200').run();
		expect((await pending(w)).uploads.map((u: any) => u.id)).toEqual([id]);
	});

	it('does not list uploads to a channel that needs reconnecting', async () => {
		const w = await world();
		await approved(w);
		await w.db.prepare("UPDATE youtube_connections SET status = 'needs_reconnect'").run();
		expect((await pending(w)).uploads).toEqual([]);
	});

	it('follows the state machine and never goes back', async () => {
		const w = await world();
		const id = await approved(w);
		let res = await report(w, id, { status: 'uploading', bytes_sent: 100, bytes_total: 1000 });
		expect(await res.json()).toEqual({ ok: true, cancel: false });
		await report(w, id, { status: 'uploading', bytes_sent: 500, bytes_total: 1000 });
		// Progress never shrinks.
		await report(w, id, { status: 'uploading', bytes_sent: 200, bytes_total: 1000 });
		expect((await getUpload(w.db, G, id))!.bytesSent).toBe(500);
		expect(
			(await report(w, id, { status: 'processing', video_id: 'abcDEF12345' })).status
		).toBe(200);
		expect((await report(w, id, { status: 'uploading' })).status).toBe(409);
		res = await report(w, id, {
			status: 'done',
			video_id: 'abcDEF12345',
			error: 'thumbnail: needs a verified channel',
		});
		expect(res.status).toBe(200);
		const row = (await getUpload(w.db, G, id))!;
		expect(row).toMatchObject({
			status: 'done',
			videoId: 'abcDEF12345',
			error: 'thumbnail: needs a verified channel',
		});
		expect(row.finishedAt).not.toBeNull();
		// Done stays done: no moving, but repeating done is fine.
		expect((await report(w, id, { status: 'failed', error: 'late' })).status).toBe(409);
		expect((await report(w, id, { status: 'processing' })).status).toBe(409);
		expect((await report(w, id, { status: 'done', video_id: 'abcDEF12345' })).status).toBe(200);
		expect((await getUpload(w.db, G, id))!.status).toBe('done');
		expect(
			(await listAudit(w.db, G)).filter((a) => a.action === 'youtube_upload_done')
		).toHaveLength(1);
	});

	it('cannot skip steps, and rejects an unknown status, a bad video id, and done without one', async () => {
		const w = await world();
		const id = await approved(w);
		expect((await report(w, id, { status: 'done', video_id: 'abcDEF12345' })).status).toBe(409);
		expect((await report(w, id, { status: 'processing' })).status).toBe(409);
		expect((await report(w, id, { status: 'approved' })).status).toBe(400);
		expect((await report(w, id, { status: 'deleted' })).status).toBe(400);
		await report(w, id, { status: 'uploading' });
		expect((await report(w, id, { status: 'done' })).status).toBe(400);
		expect((await report(w, id, { status: 'processing', video_id: '../../etc' })).status).toBe(
			400
		);
	});

	it('records a failure with a safe message', async () => {
		const w = await world();
		const id = await approved(w);
		await report(w, id, { status: 'uploading' });
		await report(w, id, {
			status: 'failed',
			error: 'Bearer ya29.leakedtokenvalue1234 at /upload?upload_id=SECRETID&x=1',
		});
		const row = (await getUpload(w.db, G, id))!;
		expect(row.status).toBe('failed');
		expect(row.error).not.toContain('ya29');
		expect(row.error).not.toContain('SECRETID');
	});

	it('tells the agent to stop when a host cancelled a running upload, and a cancelled one stays cancelled', async () => {
		const w = await world();
		const id = await approved(w);
		await report(w, id, { status: 'uploading' });
		const out: any = await (actions as any).cancel(adminEvent(w, admin(), { id: String(id) }));
		expect(out.success).toBe(true);
		const res = await report(w, id, { status: 'uploading', bytes_sent: 5 });
		expect(await res.json()).toEqual({ ok: true, cancel: true });
		await report(w, id, { status: 'cancelled' });
		expect((await getUpload(w.db, G, id))!.status).toBe('cancelled');
		expect((await report(w, id, { status: 'done', video_id: 'abcDEF12345' })).status).toBe(409);
	});

	it("another server's agent cannot report on this upload", async () => {
		const w = await world();
		const id = await approved(w);
		const foreign: any = await createAgent(w.db, OTHER_G, 'Their PC', ADMIN);
		expect((await report(w, id, { status: 'uploading' }, foreign.token)).status).toBe(404);
		expect((await getUpload(w.db, G, id))!.status).toBe('approved');
		expect((await applyAgentStatus(w.db, 999, G, id, { status: 'uploading' })).ok).toBe(false);
	});

	it('serves the chosen thumbnail only to the agent that owns an active upload', async () => {
		const w = await world();
		const id = await approved(w, { thumbnailMode: 'upload' });
		const png = new Uint8Array([
			0x89,
			0x50,
			0x4e,
			0x47,
			0x0d,
			0x0a,
			0x1a,
			0x0a,
			...Array(200).fill(7),
		]);
		expect(await saveThumb(w.db, id, png)).toBe('image/png');
		const get = (token = w.agentToken) =>
			callRoute(
				thumbRoute,
				w,
				agentReq(
					w,
					`/api/recorder/agent/youtube/uploads/${id}/thumbnail`,
					undefined,
					'GET',
					token
				),
				{ id: String(id) }
			);
		const ok = await get();
		expect(ok.headers.get('Content-Type')).toBe('image/png');
		expect([...new Uint8Array(await ok.arrayBuffer())]).toEqual([...png]);
		const foreign: any = await createAgent(w.db, OTHER_G, 'Their PC', ADMIN);
		expect((await get(foreign.token)).status).toBe(404);
		await report(w, id, { status: 'uploading' });
		await report(w, id, { status: 'processing', video_id: 'abcDEF12345' });
		await report(w, id, { status: 'done', video_id: 'abcDEF12345' });
		expect(await loadThumb(w.db, id)).toBeNull();
	});
});

describe('thumbnails', () => {
	it('keeps a 2 MB picture in pieces and gives back the same bytes, and refuses other files', async () => {
		const w = await world();
		const id = await approved(w, { thumbnailMode: 'upload' });
		const jpeg = new Uint8Array(1_999_999);
		jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
		for (let i = 4; i < jpeg.length; i += 997) jpeg[i] = i % 251;
		expect(await saveThumb(w.db, id, jpeg)).toBe('image/jpeg');
		const back = (await loadThumb(w.db, id))!;
		expect(back.length).toBe(jpeg.length);
		expect(Buffer.compare(Buffer.from(back), Buffer.from(jpeg))).toBe(0);
		expect(await saveThumb(w.db, id, new Uint8Array(2_000_001).fill(0xff))).toBe('big');
		expect(await saveThumb(w.db, id, new TextEncoder().encode('<svg onload=alert(1)>'))).toBe(
			'bad'
		);
	});
});

// ---- The owner's actions ----------------------------------------------------------------

async function done(w: World, over: any = {}) {
	const id = await approved(w, over);
	await applyAgentStatus(w.db, w.agent.agent.id, G, id, { status: 'uploading' });
	await applyAgentStatus(w.db, w.agent.agent.id, G, id, {
		status: 'processing',
		videoId: 'vid12345678',
	});
	await applyAgentStatus(w.db, w.agent.agent.id, G, id, {
		status: 'done',
		videoId: 'vid12345678',
	});
	return id;
}

describe('every action checks the person first', () => {
	const NAMES = [
		'connect',
		'disconnect',
		'makeDefault',
		'saveDefaults',
		'createPlaylist',
		'publish',
		'editUpload',
		'setPrivacy',
		'addToPlaylist',
		'deleteVideo',
		'retry',
		'cancel',
		'remove',
	];

	it('refuses someone who is not signed in', async () => {
		const w = await world();
		for (const name of NAMES) {
			const out: any = await (actions as any)[name](
				adminEvent(w, createCookieJar({}), { id: '1' })
			);
			expect(out.status, name).toBe(401);
		}
	});

	it('refuses a signed-in stranger who administers nothing, before touching anything', async () => {
		const w = await world();
		const id = await done(w);
		const before = JSON.stringify(await listUploads(w.db, G));
		const jar = createCookieJar({
			discord_user_id: STRANGER,
			discord_access_token: 'stranger-token',
		});
		w.google.calls.length = 0;
		for (const name of NAMES) {
			const out: any = await (actions as any)[name](
				adminEvent(w, jar, {
					id: String(id),
					confirm: 'delete',
					sessionId: String(w.sessionId),
					...publishForm(w),
				})
			);
			expect(out.status, name).toBe(403);
		}
		expect(w.google.calls).toEqual([]);
		expect(JSON.stringify(await listUploads(w.db, G))).toBe(before);
		expect(await listConnections(w.db, G)).toHaveLength(1);
	});

	it("an administrator of another server cannot act on this server's uploads", async () => {
		const w = await world();
		const id = await done(w);
		// The superadmin list stands in for "an admin": the upload is looked up in the server named in the URL.
		const out: any = await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' }, OTHER_G)
		);
		expect(out.status).toBe(404);
		expect(
			((await actions.cancel(adminEvent(w, admin(), { id: String(id) }, OTHER_G))) as any)
				.status
		).toBe(409);
		expect(
			((await actions.remove(adminEvent(w, admin(), { id: String(id) }, OTHER_G))) as any)
				.status
		).toBe(409);
		expect((await getUpload(w.db, G, id))!.status).toBe('done');
		expect(w.google.count(/PUT \/youtube\/v3\/videos/)).toBe(0);
	});
});

describe('publishing from the form', () => {
	it('approves each chosen video once, keeps the texts, and audits', async () => {
		const w = await world();
		const out: any = await (actions as any).publish(
			adminEvent(
				w,
				admin(),
				publishForm(w, { outputs: ['video16x9', 'video9x16'], tags: 'live, show' })
			)
		);
		expect(out.success).toBe(true);
		const rows = await listUploads(w.db, G);
		expect(rows.map((r) => r.output).sort()).toEqual(['video16x9', 'video9x16']);
		expect(rows[0].settings.tags).toEqual(['live', 'show']);
		expect(rows[0].title).toBe('Episode 1 on the server');
		// A second approval of the same outputs is refused.
		const again: any = await (actions as any).publish(
			adminEvent(w, admin(), publishForm(w, { outputs: ['video16x9'] }))
		);
		expect(again.status).toBe(400);
		expect(again.data.message).toMatch(/already queued/);
	});

	it('will not publish without an explicit made-for-kids answer', async () => {
		const w = await world();
		const form: any = publishForm(w);
		delete form.madeForKids;
		const out: any = await (actions as any).publish(adminEvent(w, admin(), form));
		expect(out.status).toBe(400);
		expect(out.data.message).toMatch(/made for kids/);
		expect(await listUploads(w.db, G)).toHaveLength(0);
	});

	it('refuses a session of another server, and a schedule that is not private or not future', async () => {
		const w = await world();
		const out: any = await (actions as any).publish(
			adminEvent(w, admin(), publishForm(w), OTHER_G)
		);
		expect(out.status).toBe(404);
		const soon = new Date(Date.now() + 3_600_000).toISOString();
		const bad: any = await (actions as any).publish(
			adminEvent(w, admin(), publishForm(w, { privacy: 'public', publishAt: soon }))
		);
		expect(bad.data.message).toMatch(/private/);
		const past: any = await (actions as any).publish(
			adminEvent(
				w,
				admin(),
				publishForm(w, { publishAt: new Date(Date.now() - 3_600_000).toISOString() })
			)
		);
		expect(past.data.message).toMatch(/future/);
		const ok: any = await (actions as any).publish(
			adminEvent(w, admin(), publishForm(w, { publishAt: soon }))
		);
		expect(ok.success).toBe(true);
		expect((await listUploads(w.db, G))[0].settings.publishAt).toBe(soon);
	});

	it('stores a chosen thumbnail and refuses a file that is not a PNG or JPEG', async () => {
		const w = await world();
		const fd = (bytes: Uint8Array, name: string) => {
			const e: any = adminEvent(w, admin(), publishForm(w, { thumbnailMode: 'upload' }));
			const form = new FormData();
			for (const [k, v] of Object.entries(publishForm(w, { thumbnailMode: 'upload' })))
				for (const x of Array.isArray(v) ? v : [v]) form.append(k, x);
			form.append('thumbnailFile', new File([new Uint8Array(bytes)], name));
			e.request = new Request(`${ORIGIN}/x`, { method: 'POST', body: form });
			return e;
		};
		const bad: any = await (actions as any).publish(
			fd(new TextEncoder().encode('not an image'), 'x.png')
		);
		expect(bad.status).toBe(400);
		expect(await listUploads(w.db, G)).toHaveLength(0);
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9,
		]);
		const ok: any = await (actions as any).publish(fd(png, 'thumb.png'));
		expect(ok.success).toBe(true);
		const [row] = await listUploads(w.db, G);
		expect(row.thumbMime).toBe('image/png');
		expect([...(await loadThumb(w.db, row.id))!]).toEqual([...png]);
	});
});

describe('defaults', () => {
	it('saves the defaults and the automatic switch, and refuses a missing kids answer', async () => {
		const w = await world();
		const form = { ...publishForm(w), autoUpload: 'on', tags: 'a1, b2' };
		delete (form as any).sessionId;
		const out: any = await (actions as any).saveDefaults(adminEvent(w, admin(), form));
		expect(out.success).toBe(true);
		const got = await getYoutubeSettings(w.db, G);
		expect(got.autoUpload).toBe(true);
		expect(got.settings.tags).toEqual(['a1', 'b2']);
		const noAnswer: any = { ...form };
		delete noAnswer.madeForKids;
		expect(
			((await (actions as any).saveDefaults(adminEvent(w, admin(), noAnswer))) as any).status
		).toBe(400);
		const off: any = await (actions as any).saveDefaults(
			adminEvent(w, admin(), { ...form, autoUpload: undefined as any })
		);
		expect(off.success).toBe(true);
		expect((await getYoutubeSettings(w.db, G)).autoUpload).toBe(false);
	});
});

describe('history actions call the right Google endpoints', () => {
	it('edit: reads the video, sends back the whole snippet and status, and keeps the row in step', async () => {
		const w = await world();
		const id = await done(w);
		w.google.calls.length = 0;
		const out: any = await (actions as any).editUpload(
			adminEvent(w, admin(), {
				id: String(id),
				title: 'New <b>title</b>',
				description: 'New description',
				tags: 'x1, y2',
				categoryId: '27',
				privacy: 'unlisted',
				publishAt: '',
			})
		);
		expect(out.success).toBe(true);
		const put = w.google.last(/PUT \/youtube\/v3\/videos/)!;
		expect(put.url.searchParams.get('part')).toBe('snippet,status');
		expect(put.auth).toMatch(/^Bearer ya29\./);
		expect(put.body.id).toBe('vid12345678');
		expect(put.body.snippet).toMatchObject({
			title: 'New btitle/b',
			description: 'New description',
			tags: ['x1', 'y2'],
			categoryId: '27',
			defaultLanguage: 'en',
		});
		expect(put.body.snippet.thumbnails).toBeUndefined();
		// The status fields that YouTube resets when omitted are sent back.
		expect(put.body.status).toMatchObject({
			privacyStatus: 'unlisted',
			embeddable: true,
			publicStatsViewable: false,
			license: 'youtube',
			selfDeclaredMadeForKids: false,
		});
		expect(put.body.status.uploadStatus).toBeUndefined();
		expect(put.body.status.publishAt).toBeUndefined();
		expect(w.google.count(/GET \/youtube\/v3\/videos/)).toBe(1);
		const row = (await getUpload(w.db, G, id))!;
		expect(row).toMatchObject({ title: 'New btitle/b' });
		expect(row.settings).toMatchObject({
			privacy: 'unlisted',
			categoryId: '27',
			tags: ['x1', 'y2'],
		});
		expect((await listAudit(w.db, G)).map((a) => a.action)).toContain('youtube_video_updated');
	});

	it('edit: a schedule goes only with private and must be in the future', async () => {
		const w = await world();
		const id = await done(w);
		const soon = new Date(Date.now() + 7_200_000).toISOString();
		const ok: any = await (actions as any).editUpload(
			adminEvent(w, admin(), {
				id: String(id),
				title: 'T',
				description: '',
				tags: '',
				categoryId: '22',
				privacy: 'private',
				publishAt: soon,
			})
		);
		expect(ok.success).toBe(true);
		expect(w.google.last(/PUT \/youtube\/v3\/videos/)!.body.status).toMatchObject({
			privacyStatus: 'private',
			publishAt: soon,
		});
		const pub: any = await (actions as any).editUpload(
			adminEvent(w, admin(), {
				id: String(id),
				title: 'T',
				description: '',
				tags: '',
				categoryId: '22',
				privacy: 'public',
				publishAt: soon,
			})
		);
		expect(pub.status).toBe(400);
		const past: any = await (actions as any).editUpload(
			adminEvent(w, admin(), {
				id: String(id),
				title: 'T',
				description: '',
				tags: '',
				categoryId: '22',
				privacy: 'private',
				publishAt: new Date(Date.now() - 1000).toISOString(),
			})
		);
		expect(past.status).toBe(400);
	});

	it('privacy: changes only the privacy, via videos.update', async () => {
		const w = await world();
		const id = await done(w);
		const out: any = await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' })
		);
		expect(out.success).toBe(true);
		expect(w.google.last(/PUT \/youtube\/v3\/videos/)!.body.status.privacyStatus).toBe(
			'public'
		);
		expect(
			(
				(await (actions as any).setPrivacy(
					adminEvent(w, admin(), { id: String(id), privacy: 'everyone' })
				)) as any
			).status
		).toBe(404);
	});

	it('playlist: adds the video with playlistItems.insert', async () => {
		const w = await world();
		const id = await done(w);
		const out: any = await (actions as any).addToPlaylist(
			adminEvent(w, admin(), { id: String(id), playlistId: 'PLfake1' })
		);
		expect(out.success).toBe(true);
		const post = w.google.last(/POST \/youtube\/v3\/playlistItems/)!;
		expect(post.body).toEqual({
			snippet: {
				playlistId: 'PLfake1',
				resourceId: { kind: 'youtube#video', videoId: 'vid12345678' },
			},
		});
		expect(
			(
				(await (actions as any).addToPlaylist(
					adminEvent(w, admin(), { id: String(id), playlistId: '../x' })
				)) as any
			).status
		).toBe(404);
	});

	it('new playlist: creates it on the default channel', async () => {
		const w = await world();
		const out: any = await (actions as any).createPlaylist(
			adminEvent(w, admin(), { title: 'Season 2 <x>', privacy: 'unlisted' })
		);
		expect(out.success).toBe(true);
		expect(out.playlistId).toBe('PLnew1');
		expect(w.google.last(/POST \/youtube\/v3\/playlists/)!.body).toEqual({
			snippet: { title: 'Season 2 x' },
			status: { privacyStatus: 'unlisted' },
		});
	});

	it('delete: needs the confirm step, then deletes on YouTube and marks the row', async () => {
		const w = await world();
		const id = await done(w);
		const no: any = await (actions as any).deleteVideo(
			adminEvent(w, admin(), { id: String(id) })
		);
		expect(no.status).toBe(400);
		expect(w.google.count(/DELETE \/youtube\/v3\/videos/)).toBe(0);
		const yes: any = await (actions as any).deleteVideo(
			adminEvent(w, admin(), { id: String(id), confirm: 'delete' })
		);
		expect(yes.success).toBe(true);
		expect(w.google.last(/DELETE \/youtube\/v3\/videos/)!.url.searchParams.get('id')).toBe(
			'vid12345678'
		);
		expect((await getUpload(w.db, G, id))!.status).toBe('deleted');
		expect((await listAudit(w.db, G)).map((a) => a.action)).toContain('youtube_video_deleted');
		// Gone already on YouTube counts as deleted; a deleted row cannot be deleted again.
		expect(
			(
				(await (actions as any).deleteVideo(
					adminEvent(w, admin(), { id: String(id), confirm: 'delete' })
				)) as any
			).status
		).toBe(404);
	});

	it('Google refusing a change is told to the owner without a token in it', async () => {
		const w = await world();
		const id = await done(w);
		const orig = w.google.fetch;
		w.google.fetch = async (i: any, init: any) =>
			init?.method === 'PUT'
				? Response.json(
						{
							error: {
								code: 403,
								message: 'The caller does not have permission',
								errors: [{ reason: 'forbidden' }],
							},
						},
						{ status: 403 }
					)
				: orig(i, init);
		const out: any = await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' })
		);
		expect(out.status).toBe(502);
		expect(out.data.message).toContain('permission');
		expect(out.data.message).not.toMatch(/ya29/);
		expect((await getUpload(w.db, G, id))!.settings.privacy).toBe('private');
	});

	it('quota exceeded and a revoked connection are explained', async () => {
		const w = await world();
		const id = await done(w);
		const orig = w.google.fetch;
		w.google.fetch = async (i: any, init: any) =>
			init?.method === 'PUT'
				? Response.json(
						{
							error: {
								code: 403,
								message: 'quota',
								errors: [{ reason: 'quotaExceeded' }],
							},
						},
						{ status: 403 }
					)
				: orig(i, init);
		const q: any = await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' })
		);
		expect(q.data.message).toMatch(/quota/);
		w.google.fetch = orig;
		await w.db.prepare('UPDATE youtube_connections SET access_expires_at = 0').run();
		w.google.invalidGrant = true;
		const r: any = await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' })
		);
		expect(r.data.message).toMatch(/connected again/);
		expect((await listConnections(w.db, G))[0].status).toBe('needs_reconnect');
	});

	it('retry, cancel and remove follow the rules', async () => {
		const w = await world();
		const id = await approved(w);
		// Cancel a queued upload: it ends at once and leaves the queue.
		expect(
			((await (actions as any).cancel(adminEvent(w, admin(), { id: String(id) }))) as any)
				.message
		).toBe('Cancelled.');
		expect(await pendingFor(w.db, w.agent.agent.id, G)).toEqual([]);
		expect(
			((await (actions as any).cancel(adminEvent(w, admin(), { id: String(id) }))) as any)
				.status
		).toBe(409);
		// A cancelled upload is not retried (only a failed one is) but can be removed.
		expect(
			((await (actions as any).retry(adminEvent(w, admin(), { id: String(id) }))) as any)
				.status
		).toBe(409);
		const id2 = await approved(w);
		await applyAgentStatus(w.db, w.agent.agent.id, G, id2, { status: 'uploading' });
		// Running: it cannot be removed, only cancelled.
		expect(
			((await (actions as any).remove(adminEvent(w, admin(), { id: String(id2) }))) as any)
				.status
		).toBe(409);
		await applyAgentStatus(w.db, w.agent.agent.id, G, id2, { status: 'failed', error: 'boom' });
		expect(
			((await (actions as any).retry(adminEvent(w, admin(), { id: String(id2) }))) as any)
				.success
		).toBe(true);
		const row = (await getUpload(w.db, G, id2))!;
		expect(row).toMatchObject({ status: 'approved', error: null, bytesSent: 0 });
		expect((await pendingFor(w.db, w.agent.agent.id, G)).map((u) => u.id)).toEqual([id2]);
		await applyAgentStatus(w.db, w.agent.agent.id, G, id2, {
			status: 'failed',
			error: 'again',
		});
		expect(
			((await (actions as any).remove(adminEvent(w, admin(), { id: String(id2) }))) as any)
				.success
		).toBe(true);
		expect(await getUpload(w.db, G, id2)).toBeNull();
		const actionsLogged = (await listAudit(w.db, G)).map((a) => a.action);
		for (const a of [
			'youtube_upload_cancelled',
			'youtube_upload_retried',
			'youtube_row_removed',
		])
			expect(actionsLogged).toContain(a);
		expect(id).not.toBe(id2);
	});

	it('a failed retry cannot start a second upload of the same video', async () => {
		const w = await world();
		const first = await approved(w);
		await applyAgentStatus(w.db, w.agent.agent.id, G, first, { status: 'uploading' });
		await applyAgentStatus(w.db, w.agent.agent.id, G, first, {
			status: 'failed',
			error: 'boom',
		});
		await approved(w); // a new approval of the same output while the first sits failed
		expect(
			((await (actions as any).retry(adminEvent(w, admin(), { id: String(first) }))) as any)
				.status
		).toBe(409);
	});
});

describe('connections', () => {
	it('sets a default, disconnects (revoking at Google) and cancels what was queued', async () => {
		const w = await world();
		const second = { ...w.google.channel, id: 'UC_fake_channel_2' };
		w.google.channel = second as any;
		await connect(w);
		const list = await listConnections(w.db, G);
		expect(list.map((c) => c.channelId)).toEqual(['UC_fake_channel_1', 'UC_fake_channel_2']);
		expect(list[0].isDefault).toBe(true);
		const [one, two] = list;
		await (actions as any).makeDefault(adminEvent(w, admin(), { id: String(two.id) }));
		expect((await listConnections(w.db, G)).find((c) => c.isDefault)!.channelId).toBe(
			'UC_fake_channel_2'
		);
		const id = await approved(w, { connectionId: one.id });
		w.google.calls.length = 0;
		const out: any = await (actions as any).disconnect(
			adminEvent(w, admin(), { id: String(one.id) })
		);
		expect(out.success).toBe(true);
		expect(out.message).toMatch(/revoked at Google/);
		const rev = w.google.last(/POST \/revoke/)!;
		expect(rev.body).toEqual({ token: '1//fake-refresh-token-AAAA' });
		expect(await listConnections(w.db, G)).toHaveLength(1);
		expect((await getUpload(w.db, G, id))!.status).toBe('cancelled');
		expect((await listAudit(w.db, G)).map((a) => a.action)).toEqual(
			expect.arrayContaining(['youtube_disconnected', 'youtube_default_set'])
		);
		// Disconnecting the default makes another channel the default.
		await (actions as any).disconnect(adminEvent(w, admin(), { id: String(two.id) }));
		expect(await listConnections(w.db, G)).toEqual([]);
	});

	it('says so when Google could not be reached to revoke', async () => {
		const w = await world();
		const [c] = await listConnections(w.db, G);
		const orig = w.google.fetch;
		w.google.fetch = async (i: any, init: any) => {
			if (String(i).includes('/revoke')) throw new Error('network down');
			return orig(i, init);
		};
		const out: any = await (actions as any).disconnect(
			adminEvent(w, admin(), { id: String(c.id) })
		);
		expect(out.success).toBe(true);
		expect(out.message).toMatch(/could not be reached/);
		expect(await listConnections(w.db, G)).toHaveLength(0);
	});
});

describe('audit never holds a secret', () => {
	it('after a whole flow, no audit row, upload row or table other than the encrypted columns holds a token', async () => {
		const w = await world();
		const id = await done(w);
		await (actions as any).setPrivacy(
			adminEvent(w, admin(), { id: String(id), privacy: 'public' })
		);
		await audit(w.db, { guildId: G, action: 'noop' });
		for (const table of [
			'release_audit',
			'youtube_uploads',
			'youtube_settings',
			'recorder_events',
			'recorder_artifacts',
		]) {
			const text = JSON.stringify(w.db.raw.prepare(`SELECT * FROM ${table}`).all());
			expect(text, table).not.toMatch(/ya29|fake-refresh|fake-access|client-secret/);
		}
	});
});
