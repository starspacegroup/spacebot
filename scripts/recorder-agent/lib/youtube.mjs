import fs from 'node:fs';

/**
 * Uploading a rendered video to YouTube, straight from this machine.
 *
 * The protocol is YouTube's resumable upload
 * (https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol): start a
 * session with the metadata, then PUT the file in chunks that are a multiple of 256 KiB, each with
 * a Content-Range. A 308 answer carries a Range header with what YouTube has so far; a 200/201 ends
 * it with the video resource. After a dropped connection or a 5xx the upload asks YouTube how much it
 * has (an empty PUT with `Content-Range: bytes * /TOTAL`) and goes on from there. Only one chunk is
 * ever in memory; the video bytes never go through SpaceBot.
 *
 * The access token comes from SpaceBot (short lived, for one approved upload) through `getToken`.
 * No function here logs a token, and errors carry only YouTube's own message.
 */

export const GOOGLE_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
export const GOOGLE_API = 'https://www.googleapis.com/youtube/v3';
export const CHUNK_UNIT = 256 * 1024;
export const DEFAULT_CHUNK = 8 * 1024 * 1024;

export class YoutubeError extends Error {
	/**
	 * @param {string} message
	 * @param {{ status?: number, reason?: string, permanent?: boolean }} [info]
	 */
	constructor(message, info = {}) {
		super(message);
		this.name = 'YoutubeError';
		this.status = info.status ?? 0;
		this.reason = info.reason ?? '';
		/** A retry will not help (a refusal by YouTube, not a network or server fault). */
		this.permanent = info.permanent ?? false;
	}
}

/** Round a wanted chunk size to a legal one: a multiple of 256 KiB, at least 256 KiB. @param {number} n */
export function legalChunk(n) {
	const units = Math.max(1, Math.floor((Number(n) || DEFAULT_CHUNK) / CHUNK_UNIT));
	return units * CHUNK_UNIT;
}

/** @param {Response} res */
async function errorBody(res) {
	const text = await res.text().catch(() => '');
	try {
		const j = JSON.parse(text);
		return {
			message: String(j?.error?.message ?? j?.error ?? text).slice(0, 300),
			reason: String(j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? ''),
		};
	} catch {
		return { message: text.slice(0, 200), reason: '' };
	}
}

/** `bytes=0-524287` becomes 524288 (the next byte to send). @param {string | null} range */
export function nextOffset(range) {
	const m = /bytes=\d+-(\d+)/.exec(range ?? '');
	return m ? Number(m[1]) + 1 : 0;
}

const MIME_BY_EXT = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

/**
 * @typedef {{
 *   file: string,
 *   metadata: Record<string, any>,
 *   notifySubscribers?: boolean,
 *   getToken: (force?: boolean) => Promise<string>,
 *   fetch?: typeof fetch,
 *   chunkSize?: number,
 *   retries?: number,
 *   backoffMs?: number,
 *   maxBackoffMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   signal?: AbortSignal,
 *   log?: { debug?: Function, info?: Function, warn?: Function },
 *   onProgress?: (sent: number, total: number) => void,
 *   session?: { uri?: string | null, save?: (uri: string | null) => void },
 *   uploadUrl?: string,
 * }} UploadOptions
 */

/**
 * Upload one video file. Resolves with the video resource YouTube returns (its `id` is the video id).
 * @param {UploadOptions} o
 * @returns {Promise<{ id: string, [k: string]: any }>}
 */
export async function uploadVideo(o) {
	const f = o.fetch ?? globalThis.fetch;
	const sleep = o.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
	const chunkSize = legalChunk(o.chunkSize ?? DEFAULT_CHUNK);
	const maxRetries = o.retries ?? 8;
	const backoff = o.backoffMs ?? 1000;
	const maxBackoff = o.maxBackoffMs ?? 60_000;
	const total = fs.statSync(o.file).size;
	if (total <= 0) throw new YoutubeError('The video file is empty.', { permanent: true });
	const mime =
		MIME_BY_EXT[/** @type {keyof typeof MIME_BY_EXT} */ (/\.[^.]+$/.exec(o.file)?.[0] ?? '')] ??
		'video/*';
	const base = o.uploadUrl ?? GOOGLE_UPLOAD;
	let uri = o.session?.uri ?? null;
	let offset = 0;
	let needStatus = !!uri;
	let failures = 0;
	let tokenForced = false;

	/** @param {unknown} err */
	const wait = async (err) => {
		failures++;
		if (failures > maxRetries) throw err instanceof Error ? err : new YoutubeError(String(err));
		const ms = Math.min(maxBackoff, backoff * 2 ** (failures - 1));
		o.log?.debug?.(`YouTube upload: retry ${failures} in ${ms} ms`);
		await sleep(ms);
	};

	const fh = await fs.promises.open(o.file, 'r');
	try {
		for (;;) {
			if (o.signal?.aborted)
				throw new YoutubeError('The upload was cancelled.', {
					permanent: true,
					reason: 'cancelled',
				});
			try {
				const token = await o.getToken(tokenForced);
				tokenForced = false;
				if (!uri) {
					uri = await startSession(f, base, token, o, total, mime);
					o.session?.save?.(uri);
					offset = 0;
					needStatus = false;
				}
				if (needStatus) {
					const res = await f(uri, {
						method: 'PUT',
						headers: {
							Authorization: `Bearer ${token}`,
							'Content-Range': `bytes */${total}`,
						},
						signal: o.signal,
					});
					if (res.status === 308) {
						offset = nextOffset(res.headers.get('Range'));
						needStatus = false;
						await res.arrayBuffer().catch(() => {});
						continue;
					}
					if (res.status === 200 || res.status === 201) return finish(res, o, total);
					if (res.status === 404 || res.status === 410) {
						// The session expired: start again from the beginning.
						uri = null;
						o.session?.save?.(null);
						offset = 0;
						needStatus = false;
						await res.arrayBuffer().catch(() => {});
						continue;
					}
					throw await httpError(res);
				}
				const end = Math.min(offset + chunkSize, total);
				const buf = Buffer.allocUnsafe(end - offset);
				const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
				if (bytesRead !== buf.length)
					throw new YoutubeError('The video file changed while it was uploading.', {
						permanent: true,
					});
				const res = await f(uri, {
					method: 'PUT',
					headers: {
						Authorization: `Bearer ${token}`,
						'Content-Type': mime,
						'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
					},
					body: buf,
					signal: o.signal,
				});
				if (res.status === 308) {
					await res.arrayBuffer().catch(() => {});
					// YouTube says what it has; never trust our own count over it.
					const got = nextOffset(res.headers.get('Range'));
					const advanced = got > offset;
					offset = got;
					o.onProgress?.(offset, total);
					if (advanced) failures = 0;
					else await wait(new YoutubeError('YouTube kept none of that chunk.'));
					continue;
				}
				if (res.status === 200 || res.status === 201) {
					o.onProgress?.(total, total);
					return finish(res, o, total);
				}
				throw await httpError(res);
			} catch (err) {
				if (o.signal?.aborted)
					throw new YoutubeError('The upload was cancelled.', {
						permanent: true,
						reason: 'cancelled',
					});
				if (err instanceof YoutubeError) {
					if (err.status === 401 && !tokenForced) {
						tokenForced = true;
						continue;
					}
					if (err.permanent) throw err;
					if (err.status === 404 || err.status === 410) {
						uri = null;
						o.session?.save?.(null);
						offset = 0;
						needStatus = false;
						await wait(err);
						continue;
					}
				}
				// A dropped connection, a timeout, a 5xx, a 429: ask how far YouTube got, then go on.
				if (uri) needStatus = true;
				await wait(err);
			}
		}
	} finally {
		await fh.close();
	}
}

/** @param {Response} res */
async function httpError(res) {
	const { message, reason } = await errorBody(res);
	const retryable = [500, 502, 503, 504, 429, 408].includes(res.status);
	return new YoutubeError(`YouTube answered ${res.status}${message ? `: ${message}` : ''}`, {
		status: res.status,
		reason,
		permanent: !retryable && res.status !== 401 && res.status !== 404 && res.status !== 410,
	});
}

/** @param {Response} res @param {UploadOptions} o @param {number} total */
async function finish(res, o, total) {
	const video = await res.json().catch(() => null);
	if (!video?.id)
		throw new YoutubeError('YouTube finished the upload but sent no video id.', {
			permanent: true,
		});
	o.onProgress?.(total, total);
	return video;
}

/** @param {typeof fetch} f @param {string} base @param {string} token @param {UploadOptions} o @param {number} total @param {string} mime */
async function startSession(f, base, token, o, total, mime) {
	const q = new URLSearchParams({
		uploadType: 'resumable',
		part: 'snippet,status',
		notifySubscribers: String(o.notifySubscribers ?? false),
	});
	const res = await f(`${base}/videos?${q}`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json; charset=UTF-8',
			'X-Upload-Content-Length': String(total),
			'X-Upload-Content-Type': mime,
		},
		body: JSON.stringify(o.metadata),
		signal: o.signal,
	});
	if (!res.ok) throw await httpError(res);
	const where = res.headers.get('Location');
	await res.arrayBuffer().catch(() => {});
	if (!where)
		throw new YoutubeError('YouTube did not give an upload address.', { status: res.status });
	return where;
}

/**
 * The video resource for videos.insert, from what SpaceBot approved (the server-side `pending` item).
 * `selfDeclaredMadeForKids` is always sent: the owner answered it.
 * @param {Record<string, any>} u
 */
export function buildMetadata(u) {
	const privacy = ['private', 'unlisted', 'public'].includes(u.privacy) ? u.privacy : 'private';
	return {
		snippet: {
			title: String(u.title ?? '').replace(/[<>]/g, ''),
			description: String(u.description ?? '').replace(/[<>]/g, ''),
			tags: Array.isArray(u.tags) ? u.tags : [],
			categoryId: String(u.category_id ?? '22'),
			...(u.default_language ? { defaultLanguage: u.default_language } : {}),
			...(u.default_audio_language ? { defaultAudioLanguage: u.default_audio_language } : {}),
		},
		status: {
			privacyStatus: privacy,
			...(privacy === 'private' && u.publish_at ? { publishAt: u.publish_at } : {}),
			selfDeclaredMadeForKids: u.made_for_kids === true,
			embeddable: u.embeddable !== false,
			publicStatsViewable: u.public_stats_viewable !== false,
			license: u.license === 'creativeCommon' ? 'creativeCommon' : 'youtube',
		},
	};
}

/**
 * Set the custom thumbnail. Needs a verified channel: a 403 says so.
 * @param {{ videoId: string, image: Buffer, mime: string, token: string, fetch?: typeof fetch, base?: string }} o
 */
export async function setThumbnail(o) {
	const f = o.fetch ?? globalThis.fetch;
	const res = await f(
		`${o.base ?? GOOGLE_UPLOAD}/thumbnails/set?${new URLSearchParams({ videoId: o.videoId, uploadType: 'media' })}`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${o.token}`, 'Content-Type': o.mime },
			body: new Uint8Array(o.image),
		}
	);
	if (res.ok) return;
	const { message } = await errorBody(res);
	throw new YoutubeError(
		res.status === 403
			? 'YouTube refused the custom thumbnail. The channel must be verified (youtube.com/verify) before it can use custom thumbnails.'
			: `YouTube refused the thumbnail (${res.status}): ${message}`,
		{ status: res.status, permanent: true }
	);
}

/**
 * Upload an SRT file as a caption track (captions.insert, 400 quota units).
 * @param {{ videoId: string, srt: Buffer, language: string, name: string, token: string, fetch?: typeof fetch, base?: string }} o
 */
export async function insertCaptions(o) {
	const f = o.fetch ?? globalThis.fetch;
	const boundary = `sbra${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	const meta = JSON.stringify({
		snippet: { videoId: o.videoId, language: o.language, name: o.name, isDraft: false },
	});
	const head = Buffer.from(
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
	);
	const body = Buffer.concat([head, o.srt, Buffer.from(`\r\n--${boundary}--`)]);
	const res = await f(
		`${o.base ?? GOOGLE_UPLOAD}/captions?${new URLSearchParams({ uploadType: 'multipart', part: 'snippet' })}`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${o.token}`,
				'Content-Type': `multipart/related; boundary=${boundary}`,
			},
			body: new Uint8Array(body),
		}
	);
	if (res.ok) return;
	const { message } = await errorBody(res);
	throw new YoutubeError(`YouTube refused the captions (${res.status}): ${message}`, {
		status: res.status,
		permanent: true,
	});
}

/** @param {{ videoId: string, playlistId: string, token: string, fetch?: typeof fetch, api?: string }} o */
export async function addToPlaylist(o) {
	const f = o.fetch ?? globalThis.fetch;
	const res = await f(`${o.api ?? GOOGLE_API}/playlistItems?part=snippet`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${o.token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			snippet: {
				playlistId: o.playlistId,
				resourceId: { kind: 'youtube#video', videoId: o.videoId },
			},
		}),
	});
	if (res.ok) return;
	const { message } = await errorBody(res);
	throw new YoutubeError(
		`YouTube would not add the video to the playlist (${res.status}): ${message}`,
		{ status: res.status, permanent: true }
	);
}
