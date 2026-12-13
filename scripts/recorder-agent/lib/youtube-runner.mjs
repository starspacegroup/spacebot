import fs from 'node:fs';
import path from 'node:path';
import { errMessage } from './client.mjs';
import { AgentError, EXIT } from './errors.mjs';
import {
	DEFAULT_CHUNK,
	YoutubeError,
	addToPlaylist,
	buildMetadata,
	insertCaptions,
	legalChunk,
	setThumbnail,
	uploadVideo,
} from './youtube.mjs';

/** What each output is called on disk (see OUTPUT_SPECS in render.mjs). Audio is never uploaded. */
export const VIDEO_FILES = Object.freeze({
	video16x9: 'video-16x9.mp4',
	video9x16: 'video-9x16.mp4',
});

const SAFE_ID = /^[0-9]{1,12}$/;
const SAFE_SESSION = /^[A-Za-z0-9_-]{1,64}$/;
const REPORT_EVERY_MS = 4000;
/** Ask for a new token when the one in hand has less than this left. */
const TOKEN_SLACK_MS = 5 * 60 * 1000;

/**
 * Runs the uploads a host approved. It asks SpaceBot what is approved, uploads each file to YouTube
 * with a short-lived token SpaceBot hands out per upload, and reports progress and the end. Nothing
 * is uploaded that is not on SpaceBot's approved list.
 */
export class YoutubeUploader {
	/**
	 * @param {{
	 *   client: any,
	 *   config: import('./config.mjs').AgentConfig,
	 *   log: import('./log.mjs').Logger,
	 *   fetch?: typeof fetch,
	 *   sleep?: (ms: number) => Promise<void>,
	 *   dryRun?: boolean,
	 *   extractFrame?: (file: string, second: number, out: string) => Promise<void>,
	 *   uploadUrl?: string,
	 *   apiUrl?: string,
	 *   uploadOptions?: Record<string, unknown>,
	 *   now?: () => number,
	 *   dir?: string,
	 * }} o
	 */
	constructor(o) {
		this.client = o.client;
		this.config = o.config;
		this.log = o.log;
		this.fetch = o.fetch ?? globalThis.fetch;
		this.sleep = o.sleep;
		this.dryRun = !!o.dryRun;
		this.extractFrame = o.extractFrame ?? defaultExtractFrame;
		this.uploadUrl = o.uploadUrl;
		this.apiUrl = o.apiUrl;
		this.uploadOptions = o.uploadOptions ?? {};
		this.now = o.now ?? Date.now;
		this.busy = false;
		/** A session folder to use instead of output_dir/session-<id> (manual runs). */
		this.dir = o.dir;
	}

	/** Approved uploads for this agent (all of them, or one session / one output). @param {{ sessionId?: string, output?: string }} [only] */
	async pending(only = {}) {
		const res = await this.client.request('GET', '/api/recorder/agent/youtube/pending', {
			retries: 1,
		});
		return (res.uploads ?? []).filter(
			(/** @type {any} */ u) =>
				(!only.sessionId || String(u.session_id) === String(only.sessionId)) &&
				(!only.output || u.output === only.output)
		);
	}

	/**
	 * One pass: fetch what is approved and run it, one upload at a time. Never throws: a problem is
	 * logged and the next poll tries again. Returns how many uploads were handled.
	 * @param {{ sessionId?: string, output?: string }} [only]
	 */
	async tick(only = {}) {
		if (this.busy) return 0;
		this.busy = true;
		let handled = 0;
		try {
			for (const u of await this.pending(only)) {
				await this.processOne(u);
				handled++;
			}
		} catch (err) {
			this.log.warn(`YouTube uploads: ${this.log.redact(errMessage(err))}`);
		} finally {
			this.busy = false;
		}
		return handled;
	}

	/** @param {any} u one item of the pending list */
	async processOne(u) {
		const id = String(u.id);
		const where = this.locate(u);
		if (!where.ok) {
			this.log.warn(`YouTube upload ${id}: ${where.message}`);
			if (!this.dryRun) await this.report(id, { status: 'failed', error: where.message });
			return 'failed';
		}
		const { file, dir } = where;
		const bytes = fs.statSync(file).size;
		if (this.dryRun) {
			this.log.info(
				`[dry run] upload ${id}: ${path.basename(file)} (${(bytes / 1048576).toFixed(1)} MiB) as "${u.title}", ${u.privacy}${u.publish_at ? ` until ${u.publish_at}` : ''}, kids: ${u.made_for_kids ? 'yes' : 'no'}${u.thumbnail?.mode !== 'none' ? `, thumbnail: ${u.thumbnail?.mode}` : ''}${u.captions?.enabled ? ', captions' : ''}${u.playlist_id ? ', playlist' : ''}`
			);
			return 'dry';
		}
		const statePath = path.join(dir, `.youtube-${id}.json`);
		const state = readState(statePath);
		const ctl = new AbortController();
		const warnings = [];
		let lastReport = 0;
		const getToken = this.tokenSource(id);
		try {
			const first = await this.report(id, {
				status: 'uploading',
				bytes_total: bytes,
				bytes_sent: state.videoId ? bytes : 0,
			});
			if (first?.cancel)
				throw new YoutubeError('The upload was cancelled.', {
					reason: 'cancelled',
					permanent: true,
				});
			let videoId = state.videoId;
			if (!videoId) {
				this.log.info(
					`Uploading ${path.basename(file)} to YouTube (upload ${id}, ${(bytes / 1048576).toFixed(1)} MiB).`
				);
				const video = await uploadVideo({
					file,
					metadata: buildMetadata(u),
					notifySubscribers: u.notify_subscribers === true,
					getToken,
					fetch: this.fetch,
					chunkSize: legalChunk(
						(this.config.youtube?.chunk_mb ?? DEFAULT_CHUNK / 1048576) * 1048576
					),
					sleep: this.sleep,
					signal: ctl.signal,
					log: this.log,
					uploadUrl: this.uploadUrl,
					session: {
						uri: state.uri ?? null,
						save: (/** @type {string | null} */ uri) => {
							state.uri = uri;
							saveState(statePath, state);
						},
					},
					onProgress: (sent, total) => {
						const t = this.now();
						if (t - lastReport < REPORT_EVERY_MS && sent < total) return;
						lastReport = t;
						this.report(id, {
							status: 'uploading',
							bytes_sent: sent,
							bytes_total: total,
						})
							.then((r) => {
								if (r?.cancel) ctl.abort();
							})
							.catch(() => {});
					},
					...this.uploadOptions,
				});
				videoId = String(video.id);
				state.videoId = videoId;
				saveState(statePath, state);
			}
			await this.report(id, {
				status: 'processing',
				video_id: videoId,
				bytes_sent: bytes,
				bytes_total: bytes,
			});
			const token = await getToken();
			await this.afterUpload(u, { dir, file, videoId, token, state, statePath, warnings });
			await this.report(id, {
				status: 'done',
				video_id: videoId,
				bytes_sent: bytes,
				bytes_total: bytes,
				...(warnings.length ? { error: warnings.join(' ') } : {}),
			});
			fs.rmSync(statePath, { force: true });
			this.log.info(
				`Upload ${id} is on YouTube as ${videoId}${warnings.length ? ` (with notes: ${warnings.join(' ')})` : ''}.`
			);
			return 'done';
		} catch (err) {
			const cancelled = err instanceof YoutubeError && err.reason === 'cancelled';
			const message = this.log.redact(describeFailure(err));
			if (cancelled) {
				this.log.info(`Upload ${id} was cancelled.`);
				await this.report(id, { status: 'cancelled' }).catch(() => {});
				fs.rmSync(statePath, { force: true });
				return 'cancelled';
			}
			this.log.error(`Upload ${id} failed: ${message}`);
			await this.report(id, { status: 'failed', error: message }).catch(() => {});
			return 'failed';
		}
	}

	/** Thumbnail, captions and playlist. A failure here is a note on the upload, never a failed upload. */
	async afterUpload(/** @type {any} */ u, /** @type {any} */ c) {
		const steps = (c.state.steps ??= {});
		const run = async (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) => {
			if (steps[name]) return;
			try {
				await fn();
				steps[name] = true;
				saveState(c.statePath, c.state);
			} catch (err) {
				const msg = this.log.redact(errMessage(err));
				this.log.warn(`Upload ${u.id}: ${name} did not work: ${msg}`);
				c.warnings.push(`${name}: ${msg}`.slice(0, 150));
				steps[name] = true;
			}
		};
		const mode = u.thumbnail?.mode;
		if (mode === 'upload' && u.thumbnail?.custom) {
			await run('thumbnail', async () => {
				const image = await this.thumbnailFromServer(u.id);
				await setThumbnail({
					videoId: c.videoId,
					image: image.bytes,
					mime: image.mime,
					token: c.token,
					fetch: this.fetch,
					base: this.uploadUrl,
				});
			});
		} else if (mode === 'frame') {
			await run('thumbnail', async () => {
				const out = path.join(c.dir, `.youtube-thumb-${u.id}.jpg`);
				try {
					await this.extractFrame(c.file, Number(u.thumbnail?.second ?? 5), out);
					await setThumbnail({
						videoId: c.videoId,
						image: fs.readFileSync(out),
						mime: 'image/jpeg',
						token: c.token,
						fetch: this.fetch,
						base: this.uploadUrl,
					});
				} finally {
					fs.rmSync(out, { force: true });
				}
			});
		}
		if (u.captions?.enabled) {
			const srt = path.join(c.dir, 'captions.srt');
			if (fs.existsSync(srt)) {
				await run('captions', () =>
					insertCaptions({
						videoId: c.videoId,
						srt: fs.readFileSync(srt),
						language: u.captions.language,
						name: u.captions.name,
						token: c.token,
						fetch: this.fetch,
						base: this.uploadUrl,
					})
				);
			} else {
				c.warnings.push(
					'captions: this session has no captions.srt (it was not transcribed).'
				);
			}
		}
		if (u.playlist_id)
			await run('playlist', () =>
				addToPlaylist({
					videoId: c.videoId,
					playlistId: u.playlist_id,
					token: c.token,
					fetch: this.fetch,
					api: this.apiUrl,
				})
			);
	}

	/** @param {string} id */
	async thumbnailFromServer(id) {
		const res = await this.fetch(
			`${this.client.baseUrl}/api/recorder/agent/youtube/uploads/${encodeURIComponent(id)}/thumbnail`,
			{
				headers: { Authorization: `Bearer ${this.client.token}` },
			}
		);
		if (!res.ok)
			throw new YoutubeError(`SpaceBot has no thumbnail for this upload (${res.status}).`, {
				permanent: true,
			});
		const bytes = Buffer.from(await res.arrayBuffer());
		return {
			bytes,
			mime: res.headers.get('Content-Type') === 'image/png' ? 'image/png' : 'image/jpeg',
		};
	}

	/** Where the file is, or why it is not. @param {any} u */
	locate(u) {
		const name = /** @type {Record<string, string>} */ (VIDEO_FILES)[u.output];
		const sid = String(u.session_id ?? '');
		if (!name)
			return {
				ok: /** @type {const} */ (false),
				message: `"${u.output}" cannot be uploaded to YouTube (only the 16:9 and 9:16 videos can).`,
			};
		if (!SAFE_SESSION.test(sid) || !SAFE_ID.test(String(u.id)))
			return { ok: /** @type {const} */ (false), message: 'The upload has an invalid id.' };
		const dir = this.dir ?? path.join(this.config.output_dir, `session-${sid}`);
		const file = path.join(dir, name);
		if (!fs.existsSync(file))
			return {
				ok: /** @type {const} */ (false),
				message: `${name} is not in ${dir} on this machine (render it first, or the agent that approved it is a different one).`,
			};
		return { ok: /** @type {const} */ (true), dir, file };
	}

	/** A function that gives a token for one upload, asking SpaceBot again five minutes before expiry. @param {string} id */
	tokenSource(id) {
		/** @type {{ token: string, expiresAt: number } | null} */
		let current = null;
		return async (force = false) => {
			if (!force && current && current.expiresAt - this.now() > TOKEN_SLACK_MS)
				return current.token;
			const res = await this.client.request('POST', '/api/recorder/agent/youtube/token', {
				json: { upload_id: Number(id) },
				retries: 2,
			});
			if (typeof res.access_token !== 'string')
				throw new YoutubeError('SpaceBot sent no access token.', { permanent: true });
			this.log.redact.add(res.access_token);
			current = { token: res.access_token, expiresAt: Number(res.expires_at) * 1000 };
			return current.token;
		};
	}

	/** @param {string} id @param {Record<string, unknown>} body */
	async report(id, body) {
		return this.client.request(
			'POST',
			`/api/recorder/agent/youtube/uploads/${encodeURIComponent(id)}/status`,
			{
				json: body,
				retries: 2,
			}
		);
	}
}

/** @param {unknown} err */
export function describeFailure(err) {
	if (err instanceof YoutubeError) {
		if (
			err.reason === 'quotaExceeded' ||
			err.reason === 'uploadLimitExceeded' ||
			err.reason === 'dailyLimitExceeded'
		)
			return `YouTube's upload quota is used up (${err.reason}). Retry after midnight Pacific Time.`;
		return err.message;
	}
	if (
		err &&
		typeof err === 'object' &&
		'status' in err &&
		/** @type {any} */ (err).status === 409
	)
		return 'SpaceBot says the channel must be connected again by a server administrator.';
	return errMessage(err);
}

/** @param {string} file @returns {{ uri?: string | null, videoId?: string, steps?: Record<string, boolean> }} */
function readState(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return {};
	}
}

/** @param {string} file @param {Record<string, unknown>} state */
function saveState(file, state) {
	// The resumable address is a capability: keep the file private to this user.
	fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}

/** @param {string} file @param {number} second @param {string} out */
async function defaultExtractFrame(file, second, out) {
	const { ffmpeg, probeDuration } = await import('./ffmpeg.mjs');
	const duration = await probeDuration(file).catch(() => 0);
	const at = duration > 1 && second >= duration - 0.5 ? duration / 2 : Math.max(0, second);
	await ffmpeg([
		'-ss',
		String(at),
		'-i',
		file,
		'-frames:v',
		'1',
		'-vf',
		'scale=1280:-2',
		'-q:v',
		'3',
		out,
	]);
	if (!fs.existsSync(out) || fs.statSync(out).size === 0)
		throw new AgentError('ffmpeg could not take a frame at that second.', {
			code: EXIT.FAILURE,
		});
}
