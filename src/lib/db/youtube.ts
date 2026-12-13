/**
 * YouTube publishing: connected channels, a server's defaults, and the upload rows. See
 * docs/release-rooms.md ("YouTube"). Tokens are encrypted here and only here; nothing in this file
 * returns a refresh token to a caller that is not about to use it at Google.
 */
import { decryptSecret, encryptSecret } from '../youtube/crypto.js';
import { YT_LIMITS, normalizeYoutubeSettings, type YoutubeSettings } from '../youtube/settings.js';
import { ACTIVE, agentMayMove, safeError, type UploadStatus } from '../youtube/status.js';
import { nowSeconds } from './releases.js';

const nullable = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));

// ---- Connections ------------------------------------------------------------------------

export type YoutubeConnection = {
	id: number;
	guildId: string;
	channelId: string;
	channelTitle: string;
	channelThumb: string | null;
	channelUrl: string | null;
	scopes: string[];
	status: 'active' | 'needs_reconnect';
	isDefault: boolean;
	connectedBy: string | null;
	createdAt: number;
	updatedAt: number;
};

const rowToConnection = (r: any): YoutubeConnection => ({
	id: Number(r.id),
	guildId: String(r.guild_id),
	channelId: String(r.channel_id),
	channelTitle: String(r.channel_title ?? ''),
	channelThumb: nullable(r.channel_thumb),
	channelUrl: nullable(r.channel_url),
	scopes: String(r.scopes ?? '')
		.split(/\s+/)
		.filter(Boolean),
	status: r.status === 'needs_reconnect' ? 'needs_reconnect' : 'active',
	isDefault: Number(r.is_default) === 1,
	connectedBy: nullable(r.connected_by),
	createdAt: Number(r.created_at),
	updatedAt: Number(r.updated_at),
});

const aad = (guildId: string, channelId: string) => `yt:${guildId}:${channelId}`;
const aadOf = (c: { guildId: string; channelId: string }) => aad(c.guildId, c.channelId);

export async function listConnections(db: any, guildId: string): Promise<YoutubeConnection[]> {
	const { results } = await db
		.prepare(
			'SELECT * FROM youtube_connections WHERE guild_id = ? ORDER BY is_default DESC, id'
		)
		.bind(guildId)
		.all();
	return (results ?? []).map(rowToConnection);
}

export async function getConnection(
	db: any,
	guildId: string,
	id: number
): Promise<YoutubeConnection | null> {
	const r = await db
		.prepare('SELECT * FROM youtube_connections WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToConnection(r) : null;
}

export async function defaultConnection(
	db: any,
	guildId: string
): Promise<YoutubeConnection | null> {
	const r = await db
		.prepare(
			`SELECT * FROM youtube_connections WHERE guild_id = ? AND status = 'active'
			 ORDER BY is_default DESC, id LIMIT 1`
		)
		.bind(guildId)
		.first();
	return r ? rowToConnection(r) : null;
}

/** Store (or replace, on reconnect) a channel's tokens. The first channel becomes the default. */
export async function saveConnection(
	db: any,
	key: string,
	input: {
		guildId: string;
		channel: { id: string; title: string; thumbnail: string | null; customUrl: string | null };
		refreshToken: string;
		accessToken: string;
		expiresAt: number;
		scopes: string;
		by: string | null;
	},
	now = nowSeconds()
): Promise<YoutubeConnection> {
	const a = aad(input.guildId, input.channel.id);
	const refresh = await encryptSecret(key, input.refreshToken, a);
	const access = await encryptSecret(key, input.accessToken, a);
	const existing = await db
		.prepare('SELECT id FROM youtube_connections WHERE guild_id = ? AND channel_id = ?')
		.bind(input.guildId, input.channel.id)
		.first();
	if (existing) {
		await db
			.prepare(
				`UPDATE youtube_connections SET channel_title = ?, channel_thumb = ?, channel_url = ?,
				   refresh_token_enc = ?, access_token_enc = ?, access_expires_at = ?, scopes = ?,
				   status = 'active', connected_by = ?, updated_at = ? WHERE id = ?`
			)
			.bind(
				input.channel.title.slice(0, 150),
				input.channel.thumbnail,
				input.channel.customUrl,
				refresh,
				access,
				input.expiresAt,
				input.scopes.slice(0, 500),
				input.by,
				now,
				existing.id
			)
			.run();
		return (await getConnection(db, input.guildId, Number(existing.id)))!;
	}
	const any = await db
		.prepare('SELECT COUNT(*) AS n FROM youtube_connections WHERE guild_id = ?')
		.bind(input.guildId)
		.first();
	const res = await db
		.prepare(
			`INSERT INTO youtube_connections (guild_id, channel_id, channel_title, channel_thumb, channel_url,
			   refresh_token_enc, access_token_enc, access_expires_at, scopes, status, is_default, connected_by,
			   created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
		)
		.bind(
			input.guildId,
			input.channel.id,
			input.channel.title.slice(0, 150),
			input.channel.thumbnail,
			input.channel.customUrl,
			refresh,
			access,
			input.expiresAt,
			input.scopes.slice(0, 500),
			Number(any?.n ?? 0) === 0 ? 1 : 0,
			input.by,
			now,
			now
		)
		.run();
	return (await getConnection(db, input.guildId, Number(res.meta?.last_row_id)))!;
}

export async function setDefaultConnection(db: any, guildId: string, id: number): Promise<boolean> {
	if (!(await getConnection(db, guildId, id))) return false;
	await db
		.prepare('UPDATE youtube_connections SET is_default = 0 WHERE guild_id = ?')
		.bind(guildId)
		.run();
	await db
		.prepare('UPDATE youtube_connections SET is_default = 1 WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.run();
	return true;
}

/** Delete the row. Queued uploads to it are cancelled. Revoke the token at Google first. */
export async function deleteConnection(
	db: any,
	guildId: string,
	id: number,
	now = nowSeconds()
): Promise<void> {
	const was = await getConnection(db, guildId, id);
	await db
		.prepare('DELETE FROM youtube_connections WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.run();
	await db
		.prepare(
			`UPDATE youtube_uploads SET status = 'cancelled', error = 'The channel was disconnected.',
			   finished_at = ?, updated_at = ? WHERE guild_id = ? AND connection_id = ? AND status = 'approved'`
		)
		.bind(now, now, guildId, id)
		.run();
	await db
		.prepare(
			`UPDATE youtube_uploads SET cancel_requested = 1, updated_at = ? WHERE guild_id = ? AND connection_id = ?
			   AND status IN ('uploading', 'processing')`
		)
		.bind(now, guildId, id)
		.run();
	if (was?.isDefault) {
		const next = await db
			.prepare('SELECT id FROM youtube_connections WHERE guild_id = ? ORDER BY id LIMIT 1')
			.bind(guildId)
			.first();
		if (next)
			await db
				.prepare('UPDATE youtube_connections SET is_default = 1 WHERE id = ?')
				.bind(next.id)
				.run();
	}
}

export async function markNeedsReconnect(db: any, id: number, now = nowSeconds()) {
	await db
		.prepare(
			`UPDATE youtube_connections SET status = 'needs_reconnect', access_token_enc = NULL, access_expires_at = 0, updated_at = ? WHERE id = ?`
		)
		.bind(now, id)
		.run();
}

/** The refresh token, decrypted, for the one caller about to use it at Google. */
export async function readRefreshToken(
	db: any,
	key: string,
	c: YoutubeConnection
): Promise<string | null> {
	const r = await db
		.prepare('SELECT refresh_token_enc FROM youtube_connections WHERE id = ?')
		.bind(c.id)
		.first();
	return r ? decryptSecret(key, String(r.refresh_token_enc), aadOf(c)) : null;
}

/** A cached access token that still has `slackSeconds` left, or null. */
export async function readCachedAccessToken(
	db: any,
	key: string,
	c: YoutubeConnection,
	slackSeconds = 300,
	now = nowSeconds()
): Promise<{ token: string; expiresAt: number } | null> {
	const r = await db
		.prepare('SELECT access_token_enc, access_expires_at FROM youtube_connections WHERE id = ?')
		.bind(c.id)
		.first();
	if (!r?.access_token_enc || Number(r.access_expires_at) - now <= slackSeconds) return null;
	const token = await decryptSecret(key, String(r.access_token_enc), aadOf(c));
	return token ? { token, expiresAt: Number(r.access_expires_at) } : null;
}

export async function storeAccessToken(
	db: any,
	key: string,
	c: YoutubeConnection,
	token: string,
	expiresAt: number,
	now = nowSeconds()
) {
	await db
		.prepare(
			'UPDATE youtube_connections SET access_token_enc = ?, access_expires_at = ?, updated_at = ? WHERE id = ?'
		)
		.bind(await encryptSecret(key, token, aadOf(c)), expiresAt, now, c.id)
		.run();
}

// ---- Defaults ---------------------------------------------------------------------------

export async function getYoutubeSettings(
	db: any,
	guildId: string
): Promise<{ settings: YoutubeSettings; autoUpload: boolean }> {
	const r = await db
		.prepare('SELECT * FROM youtube_settings WHERE guild_id = ?')
		.bind(guildId)
		.first();
	let raw: unknown = {};
	try {
		raw = JSON.parse(String(r?.settings ?? '{}'));
	} catch {
		// damaged JSON is the defaults
	}
	return {
		settings: normalizeYoutubeSettings(raw),
		autoUpload: Number(r?.auto_upload ?? 0) === 1,
	};
}

export async function saveYoutubeSettings(
	db: any,
	guildId: string,
	settings: YoutubeSettings,
	autoUpload: boolean,
	now = nowSeconds()
) {
	await db
		.prepare(
			`INSERT INTO youtube_settings (guild_id, settings, auto_upload, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET settings = excluded.settings, auto_upload = excluded.auto_upload,
			   updated_at = excluded.updated_at`
		)
		.bind(guildId, JSON.stringify(settings), autoUpload ? 1 : 0, now)
		.run();
}

// ---- Uploads ----------------------------------------------------------------------------

export type YoutubeUpload = {
	id: number;
	guildId: string;
	releaseId: number;
	sessionId: number;
	agentId: number | null;
	connectionId: number;
	output: string;
	status: UploadStatus;
	title: string;
	description: string;
	settings: YoutubeSettings;
	thumbMime: string | null;
	bytesTotal: number;
	bytesSent: number;
	videoId: string | null;
	error: string | null;
	cancelRequested: boolean;
	attempts: number;
	approvedBy: string | null;
	createdAt: number;
	updatedAt: number;
	finishedAt: number | null;
};

const rowToUpload = (r: any): YoutubeUpload => {
	let raw: unknown = {};
	try {
		raw = JSON.parse(String(r.settings ?? '{}'));
	} catch {
		// the defaults
	}
	return {
		id: Number(r.id),
		guildId: String(r.guild_id),
		releaseId: Number(r.release_id),
		sessionId: Number(r.session_id),
		agentId: r.agent_id === null || r.agent_id === undefined ? null : Number(r.agent_id),
		connectionId: Number(r.connection_id),
		output: String(r.output),
		status: r.status,
		title: String(r.title ?? ''),
		description: String(r.description ?? ''),
		settings: normalizeYoutubeSettings(raw),
		thumbMime: nullable(r.thumb_mime),
		bytesTotal: Number(r.bytes_total ?? 0),
		bytesSent: Number(r.bytes_sent ?? 0),
		videoId: nullable(r.video_id),
		error: nullable(r.error),
		cancelRequested: Number(r.cancel_requested) === 1,
		attempts: Number(r.attempts ?? 0),
		approvedBy: nullable(r.approved_by),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
		finishedAt:
			r.finished_at === null || r.finished_at === undefined ? null : Number(r.finished_at),
	};
};

export async function createUpload(
	db: any,
	u: {
		guildId: string;
		releaseId: number;
		sessionId: number;
		agentId: number;
		connectionId: number;
		output: string;
		title: string;
		description: string;
		settings: YoutubeSettings;
		approvedBy: string | null;
	},
	now = nowSeconds()
): Promise<{ ok: true; id: number } | { ok: false; error: 'duplicate' }> {
	try {
		const res = await db
			.prepare(
				`INSERT INTO youtube_uploads (guild_id, release_id, session_id, agent_id, connection_id, output, status,
				   title, description, settings, approved_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				u.guildId,
				u.releaseId,
				u.sessionId,
				u.agentId,
				u.connectionId,
				u.output,
				u.title,
				u.description,
				JSON.stringify(u.settings),
				u.approvedBy,
				now,
				now
			)
			.run();
		return { ok: true, id: Number(res.meta?.last_row_id) };
	} catch (error) {
		if (/UNIQUE/i.test(String((error as Error)?.message)))
			return { ok: false, error: 'duplicate' };
		throw error;
	}
}

export async function getUpload(
	db: any,
	guildId: string,
	id: number
): Promise<YoutubeUpload | null> {
	if (!Number.isInteger(id) || id <= 0) return null;
	const r = await db
		.prepare('SELECT * FROM youtube_uploads WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToUpload(r) : null;
}

export async function listUploads(db: any, guildId: string, limit = 50): Promise<YoutubeUpload[]> {
	const { results } = await db
		.prepare('SELECT * FROM youtube_uploads WHERE guild_id = ? ORDER BY id DESC LIMIT ?')
		.bind(guildId, limit)
		.all();
	return (results ?? []).map(rowToUpload);
}

export async function countApprovedSince(db: any, guildId: string, since: number): Promise<number> {
	const r = await db
		.prepare('SELECT COUNT(*) AS n FROM youtube_uploads WHERE guild_id = ? AND created_at >= ?')
		.bind(guildId, since)
		.first();
	return Number(r?.n ?? 0);
}

export async function countQueued(db: any, guildId: string): Promise<number> {
	const r = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM youtube_uploads WHERE guild_id = ? AND status IN ('approved','uploading','processing')`
		)
		.bind(guildId)
		.first();
	return Number(r?.n ?? 0);
}

/** How long an upload may sit in uploading or processing before another poll is handed it again. */
export const STALE_SECONDS = 600;

/** Uploads this agent should work on: queued ones, and its own that went quiet (it restarted). */
export async function pendingFor(
	db: any,
	agentId: number,
	guildId: string,
	now = nowSeconds()
): Promise<YoutubeUpload[]> {
	const { results } = await db
		.prepare(
			`SELECT u.* FROM youtube_uploads u
			  WHERE u.agent_id = ? AND u.guild_id = ?
			    AND ((u.status = 'approved' AND u.cancel_requested = 0)
			      OR (u.status IN ('uploading', 'processing') AND u.updated_at < ? AND u.cancel_requested = 0))
			    AND EXISTS (SELECT 1 FROM youtube_connections c WHERE c.id = u.connection_id AND c.status = 'active')
			  ORDER BY u.id LIMIT 5`
		)
		.bind(agentId, guildId, now - STALE_SECONDS)
		.all();
	return (results ?? []).map(rowToUpload);
}

/** An upload an agent may take a token for: its own, on its server, and still running. */
export async function uploadForAgent(
	db: any,
	agentId: number,
	guildId: string,
	id: number
): Promise<YoutubeUpload | null> {
	if (!Number.isInteger(id) || id <= 0) return null;
	const r = await db
		.prepare('SELECT * FROM youtube_uploads WHERE id = ? AND agent_id = ? AND guild_id = ?')
		.bind(id, agentId, guildId)
		.first();
	return r ? rowToUpload(r) : null;
}

export type StatusReport = {
	status: UploadStatus;
	bytesSent?: number;
	bytesTotal?: number;
	videoId?: string;
	error?: string;
};

export type StatusResult =
	| { ok: true; cancel: boolean; changed: boolean }
	| { ok: false; code: 404 | 409 | 400; error: string };

/** The agent reports progress or an end. The state machine decides; nothing moves backwards. */
export async function applyAgentStatus(
	db: any,
	agentId: number,
	guildId: string,
	id: number,
	report: StatusReport,
	now = nowSeconds()
): Promise<StatusResult> {
	const row = await uploadForAgent(db, agentId, guildId, id);
	if (!row) return { ok: false, code: 404, error: 'No such upload.' };
	const from = row.status;
	const to = report.status;
	if (report.videoId !== undefined && !/^[A-Za-z0-9_-]{6,32}$/.test(report.videoId))
		return { ok: false, code: 400, error: 'That is not a video id.' };
	if (to === 'done' && !(report.videoId ?? row.videoId))
		return { ok: false, code: 400, error: 'done needs the video id.' };
	// Reporting the end it already reached is fine (a retried report), not an error.
	if (from === to && !ACTIVE.includes(from)) return { ok: true, cancel: false, changed: false };
	if (!agentMayMove(from, to))
		return { ok: false, code: 409, error: `An upload that is ${from} cannot become ${to}.` };
	const sent = Math.max(row.bytesSent, Math.trunc(Number(report.bytesSent ?? 0)) || 0);
	const total = Math.max(row.bytesTotal, Math.trunc(Number(report.bytesTotal ?? 0)) || 0);
	const res = await db
		.prepare(
			`UPDATE youtube_uploads SET status = ?, bytes_sent = ?, bytes_total = ?, video_id = COALESCE(?, video_id),
			   error = ?, attempts = attempts + ?, updated_at = ?, finished_at = ?
			 WHERE id = ? AND status = ?`
		)
		.bind(
			to,
			sent,
			total,
			report.videoId ?? null,
			to === 'failed'
				? safeError(report.error || 'The upload failed.')
				: to === 'done' && report.error
					? safeError(report.error)
					: null,
			from === 'approved' && to === 'uploading' ? 1 : 0,
			now,
			to === 'done' || to === 'failed' || to === 'cancelled' ? now : null,
			id,
			from
		)
		.run();
	if (Number(res.meta?.changes ?? 0) === 0)
		return {
			ok: false,
			code: 409,
			error: 'The upload changed while this was sent. Ask again.',
		};
	if (to === 'done' || to === 'cancelled') await deleteThumb(db, id);
	return { ok: true, cancel: row.cancelRequested || to === 'cancelled', changed: true };
}

/** A host cancels: a queued upload ends now; a running one is told on the agent's next report. */
export async function cancelUpload(
	db: any,
	guildId: string,
	id: number,
	now = nowSeconds()
): Promise<'cancelled' | 'requested' | 'no'> {
	const row = await getUpload(db, guildId, id);
	if (!row) return 'no';
	if (row.status === 'approved') {
		const res = await db
			.prepare(
				`UPDATE youtube_uploads SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'`
			)
			.bind(now, now, id)
			.run();
		if (Number(res.meta?.changes ?? 0) > 0) {
			await deleteThumb(db, id);
			return 'cancelled';
		}
		return 'no';
	}
	if (row.status === 'uploading' || row.status === 'processing') {
		await db
			.prepare('UPDATE youtube_uploads SET cancel_requested = 1, updated_at = ? WHERE id = ?')
			.bind(now, id)
			.run();
		return 'requested';
	}
	return 'no';
}

/** A failed upload goes back to the queue. Returns false when it is not failed or an equal upload is active. */
export async function retryUpload(
	db: any,
	guildId: string,
	id: number,
	now = nowSeconds()
): Promise<boolean> {
	try {
		const res = await db
			.prepare(
				`UPDATE youtube_uploads SET status = 'approved', error = NULL, bytes_sent = 0, cancel_requested = 0,
				   finished_at = NULL, updated_at = ? WHERE guild_id = ? AND id = ? AND status = 'failed'`
			)
			.bind(now, guildId, id)
			.run();
		return Number(res.meta?.changes ?? 0) > 0;
	} catch (error) {
		if (/UNIQUE/i.test(String((error as Error)?.message))) return false;
		throw error;
	}
}

export async function markVideoDeleted(db: any, guildId: string, id: number, now = nowSeconds()) {
	await db
		.prepare(
			`UPDATE youtube_uploads SET status = 'deleted', updated_at = ? WHERE guild_id = ? AND id = ? AND status = 'done'`
		)
		.bind(now, guildId, id)
		.run();
}

export async function updateUploadTexts(
	db: any,
	guildId: string,
	id: number,
	patch: { title: string; description: string; settings: YoutubeSettings },
	now = nowSeconds()
) {
	await db
		.prepare(
			'UPDATE youtube_uploads SET title = ?, description = ?, settings = ?, updated_at = ? WHERE guild_id = ? AND id = ?'
		)
		.bind(patch.title, patch.description, JSON.stringify(patch.settings), now, guildId, id)
		.run();
}

/** Remove a finished row from the history. A running or queued one must be cancelled first. */
export async function removeUpload(db: any, guildId: string, id: number): Promise<boolean> {
	const row = await getUpload(db, guildId, id);
	if (!row || ACTIVE.includes(row.status)) return false;
	await db
		.prepare('DELETE FROM youtube_uploads WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.run();
	await deleteThumb(db, id);
	return true;
}

// ---- Custom thumbnails, in pieces -------------------------------------------------------

const PIECE = 600_000;

function toBase64(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

/** PNG or JPEG by its first bytes (the browser's file type is not trusted). */
export function sniffImage(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
	if (
		bytes.length > 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	)
		return 'image/png';
	if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return 'image/jpeg';
	return null;
}

export async function saveThumb(
	db: any,
	id: number,
	bytes: Uint8Array
): Promise<'image/png' | 'image/jpeg' | 'bad' | 'big'> {
	if (bytes.length > YT_LIMITS.thumbBytes) return 'big';
	const mime = sniffImage(bytes);
	if (!mime) return 'bad';
	const text = toBase64(bytes);
	await deleteThumb(db, id);
	for (let seq = 0, at = 0; at < text.length; seq++, at += PIECE)
		await db
			.prepare('INSERT INTO youtube_thumbs (upload_id, seq, data) VALUES (?, ?, ?)')
			.bind(id, seq, text.slice(at, at + PIECE))
			.run();
	await db.prepare('UPDATE youtube_uploads SET thumb_mime = ? WHERE id = ?').bind(mime, id).run();
	return mime;
}

export async function loadThumb(db: any, id: number): Promise<Uint8Array | null> {
	const { results } = await db
		.prepare('SELECT data FROM youtube_thumbs WHERE upload_id = ? ORDER BY seq')
		.bind(id)
		.all();
	if (!results?.length) return null;
	const bin = atob(results.map((r: any) => String(r.data)).join(''));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function deleteThumb(db: any, id: number) {
	await db.prepare('DELETE FROM youtube_thumbs WHERE upload_id = ?').bind(id).run();
}

// ---- What the pages list ----------------------------------------------------------------

/** Recent sessions of every release on the server, with the release's name. */
export async function listRecentSessions(db: any, guildId: string, limit = 12) {
	const { results } = await db
		.prepare(
			`SELECT s.id, s.release_id, s.title, s.started_at, s.ended_at, r.name AS release_name
			   FROM release_sessions s JOIN releases r ON r.id = s.release_id
			  WHERE s.guild_id = ? ORDER BY s.id DESC LIMIT ?`
		)
		.bind(guildId, limit)
		.all();
	return (results ?? []).map((r: any) => ({
		id: Number(r.id),
		releaseId: Number(r.release_id),
		releaseName: String(r.release_name),
		title: String(r.title ?? ''),
		startedAt: Number(r.started_at),
		endedAt: r.ended_at === null || r.ended_at === undefined ? null : Number(r.ended_at),
	}));
}
