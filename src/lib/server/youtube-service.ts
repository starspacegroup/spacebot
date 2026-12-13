/**
 * YouTube publishing, the part between the pages/routes and the database and Google:
 * reading the Worker secrets, keeping a fresh access token for a channel, and turning a host's
 * "publish" into an approved upload with its title and description filled in.
 */
import { getEnv } from '../env.js';
import { audit, getRelease, getSession, nowSeconds, type ReleaseSession } from '../db/releases.js';
import { listArtifacts, listEvents } from '../db/recorder.js';
import {
	countApprovedSince,
	countQueued,
	createUpload,
	defaultConnection,
	getConnection,
	getYoutubeSettings,
	markNeedsReconnect,
	readCachedAccessToken,
	readRefreshToken,
	storeAccessToken,
	type YoutubeConnection,
} from '../db/youtube.js';
import { keyBytes } from '../youtube/crypto.js';
import {
	GoogleError,
	refreshAccessToken,
	revokeToken,
	type GoogleConfig,
} from '../youtube/google.js';
import {
	normalizeYoutubeSettings,
	publishProblems,
	renderTexts,
	type YoutubeSettings,
	type YtOutput,
} from '../youtube/settings.js';
import type { Release } from '../releases/engine.js';
import { memberNames } from './token-admin.js';

export type YoutubeEnv =
	{ ok: true; google: GoogleConfig; key: string } | { ok: false; missing: string[] };

/** The three Worker secrets. Missing or malformed ones are named so the page can say what to set. */
export function youtubeEnv(platform: any, origin: string): YoutubeEnv {
	const id = getEnv('GOOGLE_CLIENT_ID', platform)?.trim();
	const secret = getEnv('GOOGLE_CLIENT_SECRET', platform)?.trim();
	const key = getEnv('YOUTUBE_TOKEN_KEY', platform)?.trim();
	const missing = [
		!id && 'GOOGLE_CLIENT_ID',
		!secret && 'GOOGLE_CLIENT_SECRET',
		(!key || !keyBytes(key)) && 'YOUTUBE_TOKEN_KEY',
	].filter(Boolean) as string[];
	if (missing.length || !id || !secret || !key) return { ok: false, missing };
	return {
		ok: true,
		google: {
			clientId: id,
			clientSecret: secret,
			redirectUri: `${origin}/api/youtube/callback`,
		},
		key,
	};
}

export const redirectUri = (origin: string) => `${origin}/api/youtube/callback`;

export type YtCtx = {
	db: any;
	key: string;
	google: GoogleConfig;
	fetch: typeof fetch;
	now?: () => number;
};

const sec = (c: { now?: () => number }) => (c.now ? c.now() : nowSeconds());

/** Slack before expiry at which a token is replaced. */
export const REFRESH_SLACK_SECONDS = 300;

export class NeedsReconnect extends Error {
	constructor() {
		super('This channel needs to be connected again.');
		this.name = 'NeedsReconnect';
	}
}

/**
 * A usable access token for a channel: the cached one while it has more than five minutes left,
 * else a new one from the refresh token. Google's `invalid_grant` marks the connection
 * `needs_reconnect` and throws NeedsReconnect.
 */
export async function accessTokenFor(
	ctx: YtCtx,
	c: YoutubeConnection
): Promise<{ token: string; expiresAt: number }> {
	if (c.status !== 'active') throw new NeedsReconnect();
	const cached = await readCachedAccessToken(ctx.db, ctx.key, c, REFRESH_SLACK_SECONDS, sec(ctx));
	if (cached) return cached;
	const refresh = await readRefreshToken(ctx.db, ctx.key, c);
	if (!refresh) {
		await markNeedsReconnect(ctx.db, c.id, sec(ctx));
		throw new NeedsReconnect();
	}
	try {
		const t = await refreshAccessToken(ctx.fetch, ctx.google, refresh);
		const expiresAt = sec(ctx) + t.expiresIn;
		await storeAccessToken(ctx.db, ctx.key, c, t.accessToken, expiresAt, sec(ctx));
		return { token: t.accessToken, expiresAt };
	} catch (error) {
		if (error instanceof GoogleError && error.needsReconnect) {
			await markNeedsReconnect(ctx.db, c.id, sec(ctx));
			throw new NeedsReconnect();
		}
		throw error;
	}
}

/** Revoke at Google (the refresh token, which also ends the access token) before the row is deleted. */
export async function revokeConnection(ctx: YtCtx, c: YoutubeConnection): Promise<boolean> {
	const refresh = await readRefreshToken(ctx.db, ctx.key, c);
	if (!refresh) return false;
	return revokeToken(ctx.fetch, ctx.google, refresh);
}

// ---- Publishing -------------------------------------------------------------------------

export const LIMITS_PUBLISH = { perHour: 30, queued: 20 } as const;

/** Who is in a session's recording, from what the agent reported: people it recorded, not skipped. */
export async function sessionSpeakers(
	db: any,
	guildId: string,
	sessionId: number
): Promise<{ id: string; name: string }[]> {
	const events = await listEvents(db, sessionId, 200);
	const ids: string[] = [];
	const skipped = new Set<string>();
	for (const e of events) {
		if (!e.userId) continue;
		if (e.type === 'speaker_skipped') skipped.add(e.userId);
		else if (e.type === 'speaker_started' && !ids.includes(e.userId)) ids.push(e.userId);
	}
	const names = await memberNames(db, guildId, ids);
	return ids.filter((i) => !skipped.has(i)).map((id) => ({ id, name: names.get(id) ?? id }));
}

export async function guildName(db: any, guildId: string, fallback = ''): Promise<string> {
	try {
		const r = await db
			.prepare('SELECT name FROM guild_metadata WHERE guild_id = ?')
			.bind(guildId)
			.first();
		if (r?.name) return String(r.name);
	} catch {
		// no metadata table: use the fallback
	}
	return fallback || 'the server';
}

/** Which of a session's videos exist (the agent reported them), as YouTube outputs. */
export async function availableOutputs(db: any, sessionId: number): Promise<YtOutput[]> {
	const files = await listArtifacts(db, sessionId);
	return (['video16x9', 'video9x16'] as const).filter((o) => files.some((f) => f.kind === o));
}

export type ApproveInput = {
	db: any;
	origin: string;
	guildId: string;
	guildName?: string;
	release: Release;
	session: ReleaseSession;
	output: YtOutput;
	settings: YoutubeSettings;
	actorId: string | null;
	now?: number;
	/** Automatic approvals drop a schedule that has passed instead of refusing. */
	lenient?: boolean;
};

export type ApproveResult =
	{ ok: true; id: number; connection: YoutubeConnection } | { ok: false; error: string };

/** Make the approved upload row. The only way a video gets published. */
export async function approveUpload(a: ApproveInput): Promise<ApproveResult> {
	const now = a.now ?? nowSeconds();
	if (!a.release.recordAgentId) return { ok: false, error: 'noAgent' };
	if (!(await availableOutputs(a.db, a.session.id)).includes(a.output))
		return { ok: false, error: 'noVideo' };
	let settings = a.settings;
	if (a.lenient && settings.publishAt && Date.parse(settings.publishAt) / 1000 <= now)
		settings = { ...settings, publishAt: null };
	const problems = publishProblems(settings, null, now).filter((p) => p !== 'noOutput');
	if (problems.length) return { ok: false, error: problems[0] };
	const connection = settings.connectionId
		? await getConnection(a.db, a.guildId, settings.connectionId)
		: await defaultConnection(a.db, a.guildId);
	if (!connection) return { ok: false, error: 'noChannel' };
	if (connection.status !== 'active') return { ok: false, error: 'needsReconnect' };
	if ((await countApprovedSince(a.db, a.guildId, now - 3600)) >= LIMITS_PUBLISH.perHour)
		return { ok: false, error: 'rateLimited' };
	if ((await countQueued(a.db, a.guildId)) >= LIMITS_PUBLISH.queued)
		return { ok: false, error: 'queueFull' };
	const speakers = await sessionSpeakers(a.db, a.guildId, a.session.id);
	const name = a.guildName ?? (await guildName(a.db, a.guildId));
	const { title, description } = renderTexts(settings, {
		title: a.session.title || a.release.name,
		startedAt: a.session.startedAt,
		server: name,
		speakers: speakers.map((s) => s.name),
		durationSeconds: a.session.endedAt ? a.session.endedAt - a.session.startedAt : 0,
		releaseUrl: `${a.origin}/sign/${a.guildId}/${a.release.id}`,
	});
	const made = await createUpload(
		a.db,
		{
			guildId: a.guildId,
			releaseId: a.release.id,
			sessionId: a.session.id,
			agentId: a.release.recordAgentId,
			connectionId: connection.id,
			output: a.output,
			title,
			description,
			settings: { ...settings, connectionId: connection.id, outputs: [a.output] },
			approvedBy: a.actorId,
		},
		now
	);
	if (!made.ok) return { ok: false, error: (made as { error: string }).error };
	await audit(a.db, {
		guildId: a.guildId,
		releaseId: a.release.id,
		actorId: a.actorId,
		action: a.actorId ? 'youtube_publish_approved' : 'youtube_publish_auto_approved',
		detail: `upload ${made.id}: ${a.output} of session ${a.session.id} to ${connection.channelTitle} as ${settings.privacy}`,
		now,
	});
	return { ok: true, id: made.id, connection };
}

/**
 * The agent has reported a session's videos. When the server turned "upload automatically" on,
 * approve the default outputs with the defaults. Safe to run twice: an output already queued or
 * done is not queued again.
 */
export async function autoApprove(db: any, origin: string, sessionId: number): Promise<number[]> {
	const session = await getSession(db, sessionId);
	if (!session) return [];
	const row = await db
		.prepare('SELECT * FROM releases WHERE id = ?')
		.bind(session.releaseId)
		.first();
	if (!row) return [];
	const release = await getRelease(db, String(row.guild_id), session.releaseId);
	if (!release) return [];
	const { settings, autoUpload } = await getYoutubeSettings(db, release.guildId);
	if (!autoUpload) return [];
	const made: number[] = [];
	for (const output of settings.outputs) {
		const res = await approveUpload({
			db,
			origin,
			guildId: release.guildId,
			release,
			session,
			output,
			settings: normalizeYoutubeSettings(settings),
			actorId: null,
			lenient: true,
		});
		if (res.ok) made.push(res.id);
	}
	return made;
}
