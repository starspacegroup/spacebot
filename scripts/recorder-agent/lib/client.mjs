import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AgentError, EXIT } from './errors.mjs';

export const EVENT_TYPES = [
	'agent_joined',
	'agent_left',
	'speaker_started',
	'speaker_skipped',
	'recording_started',
	'recording_stopped',
	'error',
];

const BATCH_SIZE = 100;

export class ApiError extends Error {
	/**
	 * @param {string} message
	 * @param {{ status: number, body?: string }} info
	 */
	constructor(message, info) {
		super(message);
		this.name = 'ApiError';
		this.status = info.status;
		this.body = info.body;
	}
}

/** @param {unknown} err */
function isRetryable(err) {
	if (err instanceof ApiError)
		return err.status >= 500 || err.status === 429 || err.status === 408;
	return true; // network error, timeout, DNS
}

/**
 * A 4xx that will never succeed on a retry: the entry is bad, not the server or the token.
 * @param {ApiError} err
 */
function isDroppable(err) {
	return err.status >= 400 && err.status < 500 && ![401, 403, 408, 429].includes(err.status);
}

/**
 * HTTPS JSON client for the SpaceBot recorder-agent protocol.
 *
 * Recording never waits on the server. Events, job statuses and artifact lists go to a
 * queue file on disk first and are sent in order whenever the server answers.
 */
export class ServerClient {
	/**
	 * @param {{
	 *   baseUrl: string,
	 *   token: string,
	 *   queuePath?: string,
	 *   fetch?: typeof fetch,
	 *   retries?: number,
	 *   backoffMs?: number,
	 *   maxBackoffMs?: number,
	 *   timeoutMs?: number,
	 *   sleep?: (ms: number) => Promise<void>,
	 *   log?: import('./log.mjs').Logger,
	 * }} options
	 */
	constructor(options) {
		this.baseUrl = options.baseUrl.replace(/\/+$/, '');
		this.token = options.token;
		this.fetch = options.fetch ?? globalThis.fetch;
		this.retries = options.retries ?? 3;
		this.backoffMs = options.backoffMs ?? 500;
		this.maxBackoffMs = options.maxBackoffMs ?? 8000;
		this.timeoutMs = options.timeoutMs ?? 20_000;
		this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		this.log = options.log;
		this.queuePath = options.queuePath;
		/** @type {Array<Record<string, any>>} */
		this.queue = [];
		this.online = /** @type {boolean | null} */ (null);
		this.flushing = /** @type {Promise<unknown> | null} */ (null);
		this.loadQueue();
	}

	/**
	 * One HTTP call with retries and backoff.
	 * @param {string} method
	 * @param {string} pathname
	 * @param {{ json?: unknown, body?: Buffer, contentType?: string, query?: Record<string, string>, retries?: number, timeoutMs?: number, raw?: boolean }} [opts]
	 */
	async request(method, pathname, opts = {}) {
		const retries = opts.retries ?? this.retries;
		let url = this.baseUrl + pathname;
		if (opts.query) url += `?${new URLSearchParams(opts.query)}`;
		/** @type {Record<string, string>} */
		const headers = {
			Authorization: `Bearer ${this.token}`,
			Accept: opts.raw ? 'image/*' : 'application/json',
		};
		/** @type {BodyInit | undefined} */
		let body;
		if (opts.body) {
			body = new Uint8Array(opts.body);
			headers['Content-Type'] = opts.contentType ?? 'application/octet-stream';
		} else if (opts.json !== undefined) {
			body = JSON.stringify(opts.json);
			headers['Content-Type'] = 'application/json';
		}
		let attempt = 0;
		for (;;) {
			try {
				const res = await this.fetch(url, {
					method,
					headers,
					body,
					signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
				});
				if (opts.raw && res.ok) {
					const bytes = Buffer.from(await res.arrayBuffer());
					this.online = true;
					return bytes;
				}
				const text = await res.text();
				if (!res.ok) {
					throw new ApiError(describeHttpError(method, pathname, res.status, text), {
						status: res.status,
						body: text,
					});
				}
				this.online = true;
				return text ? JSON.parse(text) : {};
			} catch (err) {
				if (!(err instanceof ApiError)) this.online = false;
				else if (err.status >= 500) this.online = false;
				else this.online = true;
				if (attempt >= retries || !isRetryable(err)) throw err;
				attempt++;
				await this.sleep(Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempt - 1)));
			}
		}
	}

	/** Heartbeat and job list. One attempt: the caller's loop is the retry. */
	async poll() {
		return this.request('GET', '/api/recorder/agent/poll', { retries: 0 });
	}

	/**
	 * Roster of people with a valid signature right now.
	 * @param {string} sessionId
	 * @returns {Promise<{ session_id: string, users: Array<{ user_id: string, name: string, avatar_url?: string | null }> }>}
	 */
	async roster(sessionId) {
		return this.request(
			'GET',
			`/api/recorder/agent/sessions/${encodeURIComponent(sessionId)}/roster`,
			{ retries: 2 }
		);
	}

	/**
	 * Send one audio chunk for speech-to-text.
	 * @param {string} sessionId
	 * @param {Buffer} audio
	 * @param {{ language: string, contentType: string }} opts
	 * @returns {Promise<{ words: Array<{ word: string, start: number, end: number }>, text: string }>}
	 */
	async transcribeChunk(sessionId, audio, { language, contentType }) {
		return this.request(
			'POST',
			`/api/recorder/agent/sessions/${encodeURIComponent(sessionId)}/transcribe`,
			{ query: { language }, body: audio, contentType, retries: 2 }
		);
	}

	/**
	 * The server's brand for a session: `{ spec, assets: [{ id, name, mime, bytes, url }] }`.
	 * Rendering never waits long for it: one retry, a short timeout.
	 * @param {string} sessionId
	 * @returns {Promise<{ spec: any, assets: Array<{ id: string, name?: string, mime: string, bytes?: number, url?: string }> }>}
	 */
	async brand(sessionId) {
		return this.request(
			'GET',
			`/api/recorder/agent/sessions/${encodeURIComponent(sessionId)}/brand`,
			{ retries: 1, timeoutMs: 10_000 }
		);
	}

	/**
	 * The bytes of one brand picture.
	 * @param {string} assetId
	 * @returns {Promise<Buffer>}
	 */
	async asset(assetId) {
		return this.request('GET', `/api/recorder/agent/assets/${encodeURIComponent(assetId)}`, {
			retries: 1,
			timeoutMs: 20_000,
			raw: true,
		});
	}

	// Queued writes -----------------------------------------------------------------

	/**
	 * @param {string} sessionId
	 * @param {{ type: string, user_id?: string, detail?: string, at?: string }} event
	 */
	queueEvent(sessionId, event) {
		if (!EVENT_TYPES.includes(event.type))
			throw new Error(`Unknown event type "${event.type}"`);
		this.enqueue({
			kind: 'event',
			session_id: sessionId,
			event: { ...event, at: event.at ?? new Date().toISOString() },
		});
	}

	/**
	 * @param {string} jobId
	 * @param {'running' | 'done' | 'failed'} status
	 * @param {string} [detail]
	 */
	queueStatus(jobId, status, detail) {
		this.enqueue({
			kind: 'status',
			job_id: jobId,
			body: { status, ...(detail ? { detail } : {}) },
		});
	}

	/**
	 * @param {string} sessionId
	 * @param {Array<{ name: string, bytes: number, kind: string }>} files
	 */
	queueArtifacts(sessionId, files) {
		this.enqueue({ kind: 'artifacts', session_id: sessionId, files });
	}

	/** @param {Record<string, any>} entry */
	enqueue(entry) {
		const full = { id: crypto.randomUUID(), ...entry };
		this.queue.push(full);
		if (this.queuePath) {
			fs.mkdirSync(path.dirname(this.queuePath), { recursive: true });
			fs.appendFileSync(this.queuePath, `${JSON.stringify(full)}\n`);
		}
	}

	loadQueue() {
		if (!this.queuePath || !fs.existsSync(this.queuePath)) return;
		for (const line of fs.readFileSync(this.queuePath, 'utf8').split('\n')) {
			if (!line.trim()) continue;
			try {
				this.queue.push(JSON.parse(line));
			} catch {
				// a half-written last line after a crash; skip it
			}
		}
	}

	saveQueue() {
		if (!this.queuePath) return;
		if (this.queue.length === 0) {
			fs.rmSync(this.queuePath, { force: true });
			return;
		}
		const tmp = `${this.queuePath}.tmp`;
		fs.writeFileSync(tmp, this.queue.map((e) => JSON.stringify(e)).join('\n') + '\n');
		fs.renameSync(tmp, this.queuePath);
	}

	/** Entries waiting for the server. */
	get pending() {
		return this.queue.length;
	}

	/**
	 * Send what is queued, in order. Stops at the first sign the server is down and keeps
	 * the rest. Entries the server rejects with a 4xx are dropped so one bad entry cannot
	 * block the queue forever.
	 */
	flush() {
		this.flushing ??= this.doFlush().finally(() => {
			this.flushing = null;
		});
		return this.flushing;
	}

	async doFlush() {
		let sent = 0;
		let dropped = 0;
		while (this.queue.length > 0) {
			const head = this.queue[0];
			/** @type {Array<Record<string, any>>} */
			let taken = [head];
			try {
				if (head.kind === 'event') {
					taken = [];
					for (const e of this.queue) {
						if (e.kind !== 'event' || e.session_id !== head.session_id) break;
						taken.push(e);
						if (taken.length >= BATCH_SIZE) break;
					}
					await this.request(
						'POST',
						`/api/recorder/agent/sessions/${encodeURIComponent(head.session_id)}/events`,
						{ json: { events: taken.map((e) => e.event) }, retries: 1 }
					);
				} else if (head.kind === 'status') {
					await this.request(
						'POST',
						`/api/recorder/agent/jobs/${encodeURIComponent(head.job_id)}/status`,
						{ json: head.body, retries: 1 }
					);
				} else if (head.kind === 'artifacts') {
					await this.request(
						'POST',
						`/api/recorder/agent/sessions/${encodeURIComponent(head.session_id)}/artifacts`,
						{ json: { files: head.files }, retries: 1 }
					);
				}
				sent += taken.length;
			} catch (err) {
				if (err instanceof ApiError && isDroppable(err)) {
					this.log?.warn(`Dropping a queued ${head.kind}: ${err.message}`);
					dropped += taken.length;
				} else {
					this.log?.debug(
						`Server unreachable, ${this.queue.length} queued: ${errMessage(err)}`
					);
					break;
				}
			}
			this.queue.splice(0, taken.length);
			this.saveQueue();
		}
		return { sent, dropped, remaining: this.queue.length };
	}
}

/** A client that talks to nothing: manual `record` runs without a server. */
export class NullClient {
	pending = 0;
	online = null;
	/** @param {import('./log.mjs').Logger} [log] */
	constructor(log) {
		this.log = log;
	}
	/**
	 * @param {string} _sid
	 * @param {{ type: string, detail?: string }} event
	 */
	queueEvent(_sid, event) {
		this.log?.debug(`event ${event.type}${event.detail ? `: ${event.detail}` : ''}`);
	}
	queueStatus() {}
	queueArtifacts() {}
	/** No server: a render uses the saved brand or the defaults. */
	async brand() {
		return null;
	}
	async asset() {
		return null;
	}
	async flush() {
		return { sent: 0, dropped: 0, remaining: 0 };
	}
}

/**
 * @param {string} method
 * @param {string} pathname
 * @param {number} status
 * @param {string} body
 */
function describeHttpError(method, pathname, status, body) {
	let detail = '';
	try {
		const parsed = JSON.parse(body);
		detail = parsed?.message || parsed?.error || '';
	} catch {
		detail = body.slice(0, 200);
	}
	let hint = '';
	if (status === 401 || status === 403) {
		hint =
			' The server refused the agent token: check that the token is current and belongs to this agent.';
	}
	return `${method} ${pathname} failed with ${status}${detail ? `: ${detail}` : ''}.${hint}`;
}

/** @param {unknown} err */
export function errMessage(err) {
	return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} err
 * @returns {AgentError}
 */
export function asServerError(err) {
	if (err instanceof AgentError) return err;
	return new AgentError(`Cannot reach the SpaceBot server: ${errMessage(err)}`, {
		code: EXIT.SERVER,
		hint: 'Check server_url in the config and your network. Recording continues and queues events until the server is back.',
	});
}
