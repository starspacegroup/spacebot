/**
 * Google's OAuth and YouTube Data API v3, over an injected `fetch` so tests use a fake Google.
 * Nothing here logs or returns a token in an error message.
 *
 * Scope: one scope, `youtube.force-ssl`. Google's reference pages list it as accepted by every
 * call SpaceBot makes (videos.insert/update/delete/list, thumbnails.set, captions.insert,
 * playlistItems.insert, playlists.list/insert, channels.list), and captions.insert accepts only
 * this one (or youtubepartner). `youtube.upload` alone would not cover captions or edits.
 */

export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
export const GOOGLE_URLS = {
	auth: 'https://accounts.google.com/o/oauth2/v2/auth',
	token: 'https://oauth2.googleapis.com/token',
	revoke: 'https://oauth2.googleapis.com/revoke',
	api: 'https://www.googleapis.com/youtube/v3',
} as const;

export type GoogleConfig = {
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	urls?: Partial<typeof GOOGLE_URLS>;
};
type Fetch = typeof fetch;

export class GoogleError extends Error {
	status: number;
	reason: string;
	/** The refresh token no longer works: the owner must connect again. */
	needsReconnect: boolean;
	constructor(message: string, status: number, reason: string, needsReconnect = false) {
		super(message);
		this.name = 'GoogleError';
		this.status = status;
		this.reason = reason;
		this.needsReconnect = needsReconnect;
	}
}

const urls = (c: GoogleConfig) => ({ ...GOOGLE_URLS, ...(c.urls ?? {}) });

export function buildAuthUrl(
	c: GoogleConfig,
	o: { state: string; challenge: string; loginHint?: string }
): string {
	const q = new URLSearchParams({
		response_type: 'code',
		client_id: c.clientId,
		redirect_uri: c.redirectUri,
		scope: YOUTUBE_SCOPE,
		state: o.state,
		code_challenge: o.challenge,
		code_challenge_method: 'S256',
		access_type: 'offline',
		prompt: 'consent',
		include_granted_scopes: 'false',
	});
	return `${urls(c).auth}?${q}`;
}

async function readJson(res: Response): Promise<any> {
	const text = await res.text();
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		return { raw: text.slice(0, 200) };
	}
}

function oauthError(res: Response, body: any): GoogleError {
	const code = String(body?.error ?? 'oauth_error');
	const invalid = code === 'invalid_grant';
	return new GoogleError(
		invalid
			? 'Google no longer accepts this connection. Connect the channel again.'
			: `Google refused the request (${code}).`,
		res.status,
		code,
		invalid
	);
}

export type TokenSet = {
	accessToken: string;
	refreshToken: string | null;
	expiresIn: number;
	scope: string;
};

async function tokenCall(
	f: Fetch,
	c: GoogleConfig,
	form: Record<string, string>
): Promise<TokenSet> {
	const res = await f(urls(c).token, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: 'application/json',
		},
		body: new URLSearchParams({
			client_id: c.clientId,
			client_secret: c.clientSecret,
			...form,
		}),
	});
	const body = await readJson(res);
	if (!res.ok || typeof body.access_token !== 'string') throw oauthError(res, body);
	return {
		accessToken: body.access_token,
		refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
		expiresIn: Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600,
		scope: String(body.scope ?? ''),
	};
}

export const exchangeCode = (f: Fetch, c: GoogleConfig, code: string, verifier: string) =>
	tokenCall(f, c, {
		grant_type: 'authorization_code',
		code,
		redirect_uri: c.redirectUri,
		code_verifier: verifier,
	});

export const refreshAccessToken = (f: Fetch, c: GoogleConfig, refreshToken: string) =>
	tokenCall(f, c, { grant_type: 'refresh_token', refresh_token: refreshToken });

/** Revoke a token at Google. Returns true when Google accepted it (or it was already invalid). */
export async function revokeToken(f: Fetch, c: GoogleConfig, token: string): Promise<boolean> {
	try {
		const res = await f(urls(c).revoke, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token }),
		});
		if (res.ok) return true;
		const body = await readJson(res);
		return body?.error === 'invalid_token';
	} catch {
		return false;
	}
}

async function api(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string,
	method: string,
	path: string,
	o: { query?: Record<string, string>; json?: unknown } = {}
): Promise<any> {
	const q = o.query ? `?${new URLSearchParams(o.query)}` : '';
	const res = await f(`${urls(c).api}${path}${q}`, {
		method,
		headers: {
			Authorization: `Bearer ${accessToken}`,
			Accept: 'application/json',
			...(o.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
		},
		body: o.json !== undefined ? JSON.stringify(o.json) : undefined,
	});
	if (res.status === 204) return {};
	const body = await readJson(res);
	if (!res.ok) {
		const reason = String(
			body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? res.status
		);
		const message = String(body?.error?.message ?? `YouTube answered ${res.status}.`).slice(
			0,
			300
		);
		throw new GoogleError(message, res.status, reason, res.status === 401);
	}
	return body;
}

export type Channel = {
	id: string;
	title: string;
	thumbnail: string | null;
	customUrl: string | null;
};

export async function listMyChannels(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string
): Promise<Channel[]> {
	const body = await api(f, c, accessToken, 'GET', '/channels', {
		query: { part: 'snippet', mine: 'true', maxResults: '50' },
	});
	return (body.items ?? [])
		.filter((i: any) => typeof i?.id === 'string')
		.map((i: any) => ({
			id: String(i.id),
			title: String(i.snippet?.title ?? ''),
			thumbnail:
				i.snippet?.thumbnails?.default?.url ?? i.snippet?.thumbnails?.medium?.url ?? null,
			customUrl: i.snippet?.customUrl ? String(i.snippet.customUrl) : null,
		}));
}

export type Playlist = { id: string; title: string };

export async function listPlaylists(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string
): Promise<Playlist[]> {
	const out: Playlist[] = [];
	let pageToken = '';
	for (let page = 0; page < 4; page++) {
		const body = await api(f, c, accessToken, 'GET', '/playlists', {
			query: {
				part: 'snippet',
				mine: 'true',
				maxResults: '50',
				...(pageToken ? { pageToken } : {}),
			},
		});
		for (const i of body.items ?? [])
			out.push({ id: String(i.id), title: String(i.snippet?.title ?? '') });
		pageToken = String(body.nextPageToken ?? '');
		if (!pageToken) break;
	}
	return out;
}

export async function createPlaylist(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string,
	title: string,
	privacy: 'private' | 'unlisted' | 'public'
): Promise<Playlist> {
	const body = await api(f, c, accessToken, 'POST', '/playlists', {
		query: { part: 'snippet,status' },
		json: { snippet: { title }, status: { privacyStatus: privacy } },
	});
	return { id: String(body.id), title: String(body.snippet?.title ?? title) };
}

export async function addToPlaylist(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string,
	playlistId: string,
	videoId: string
) {
	await api(f, c, accessToken, 'POST', '/playlistItems', {
		query: { part: 'snippet' },
		json: { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } },
	});
}

export type VideoEdit = {
	title: string;
	description: string;
	tags: string[];
	categoryId: string;
	privacy: 'private' | 'unlisted' | 'public';
	/** ISO UTC; only kept when privacy is private. */
	publishAt: string | null;
};

/**
 * videos.update. YouTube resets the status fields a request leaves out, and needs title and
 * categoryId whenever the snippet is sent, so this reads the video first and sends all of it back.
 */
export async function updateVideo(
	f: Fetch,
	c: GoogleConfig,
	accessToken: string,
	videoId: string,
	edit: VideoEdit
) {
	const current = await api(f, c, accessToken, 'GET', '/videos', {
		query: { part: 'snippet,status', id: videoId },
	});
	const item = current.items?.[0];
	if (!item)
		throw new GoogleError('That video no longer exists on YouTube.', 404, 'videoNotFound');
	const status: Record<string, unknown> = { ...(item.status ?? {}), privacyStatus: edit.privacy };
	delete status.publishAt;
	if (edit.privacy === 'private' && edit.publishAt) status.publishAt = edit.publishAt;
	// Output-only fields cannot be sent back.
	for (const k of ['uploadStatus', 'failureReason', 'rejectionReason', 'madeForKids'])
		delete status[k];
	const snippet: Record<string, unknown> = {
		...(item.snippet ?? {}),
		title: edit.title,
		description: edit.description,
		tags: edit.tags,
		categoryId: edit.categoryId,
	};
	for (const k of [
		'publishedAt',
		'channelId',
		'thumbnails',
		'channelTitle',
		'liveBroadcastContent',
		'localized',
	])
		delete snippet[k];
	await api(f, c, accessToken, 'PUT', '/videos', {
		query: { part: 'snippet,status' },
		json: { id: videoId, snippet, status },
	});
}

export async function deleteVideo(f: Fetch, c: GoogleConfig, accessToken: string, videoId: string) {
	await api(f, c, accessToken, 'DELETE', '/videos', { query: { id: videoId } });
}
