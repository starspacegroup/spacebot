import http from 'node:http';

/**
 * A fake of the SpaceBot recorder-agent server. It implements exactly the contract in
 * docs/recorder-agent.md so the client, the runner and the transcription provider can be
 * tested without the real server or the network.
 */
export class FakeRecorderServer {
	/** @param {{ token?: string }} [options] */
	constructor(options = {}) {
		this.token = options.token ?? 'test-agent-token-123456';
		/** @type {Array<Record<string, any>>} */
		this.pendingJobs = [];
		/** @type {Array<{ job: string, status: string, detail?: string }>} */
		this.statuses = [];
		/** @type {Map<string, any[]>} */
		this.rosters = new Map();
		/** @type {Map<string, any[]>} */
		this.events = new Map();
		/** @type {Array<{ session: string, bytes: number, contentType: string, language: string | null }>} */
		this.transcribed = [];
		/** @type {Array<{ session: string, files: any[] }>} */
		this.artifacts = [];
		this.polls = 0;
		this.rosterFetches = 0;
		/** When true every request fails like a dead server (connection reset). */
		this.down = false;
		/** @type {(audio: Buffer, query: URLSearchParams) => { words: any[], text: string }} */
		this.transcriber = () => ({ words: [], text: '' });
		/** @type {Map<string, Buffer>} */
		this.files = new Map();
		/** Brand per session: { spec, assets: [{ id, name, mime, bytes, url }] }. Unset: an empty brand. @type {Map<string, any>} */
		this.brands = new Map();
		/** Brand picture bytes by asset id. @type {Map<string, Buffer>} */
		this.assets = new Map();
		this.brandFetches = 0;
		this.server = http.createServer((req, res) => void this.handle(req, res));
		this.url = '';
	}

	async listen() {
		await new Promise((resolve) =>
			this.server.listen(0, '127.0.0.1', () => resolve(undefined))
		);
		const addr = /** @type {import('node:net').AddressInfo} */ (this.server.address());
		this.url = `http://127.0.0.1:${addr.port}`;
		return this.url;
	}

	async close() {
		this.server.closeAllConnections();
		await new Promise((resolve) => this.server.close(() => resolve(undefined)));
	}

	/** @param {Record<string, any>} job */
	addJob(job) {
		this.pendingJobs.push(job);
	}

	/**
	 * @param {string} sessionId
	 * @param {Array<{ user_id: string, name: string, avatar_url?: string | null }>} users
	 */
	setRoster(sessionId, users) {
		this.rosters.set(sessionId, users);
	}

	/** @param {string} sessionId */
	eventsFor(sessionId) {
		return this.events.get(sessionId) ?? [];
	}

	/**
	 * @param {http.IncomingMessage} req
	 * @param {http.ServerResponse} res
	 */
	async handle(req, res) {
		if (this.down) {
			req.socket.destroy();
			return;
		}
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks);
		const url = new URL(req.url ?? '/', 'http://x');
		const send = (/** @type {number} */ status, /** @type {unknown} */ body) => {
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(body));
		};
		if (req.method === 'GET' && this.files.has(url.pathname)) {
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end(this.files.get(url.pathname));
			return;
		}
		if (req.headers.authorization !== `Bearer ${this.token}`) {
			send(401, { error: 'bad token' });
			return;
		}
		const p = url.pathname;
		let m;
		if (req.method === 'GET' && p === '/api/recorder/agent/poll') {
			this.polls++;
			const jobs = this.pendingJobs.splice(0);
			send(200, { agent: { id: 'agent-1', name: 'Test agent' }, jobs });
		} else if (
			req.method === 'POST' &&
			(m = p.match(/^\/api\/recorder\/agent\/jobs\/([^/]+)\/status$/))
		) {
			const body = JSON.parse(raw.toString() || '{}');
			if (!['running', 'done', 'failed'].includes(body.status))
				return send(400, { error: 'status' });
			this.statuses.push({ job: decodeURIComponent(m[1]), ...body });
			send(200, { ok: true });
		} else if (
			req.method === 'GET' &&
			(m = p.match(/^\/api\/recorder\/agent\/sessions\/([^/]+)\/roster$/))
		) {
			this.rosterFetches++;
			const sid = decodeURIComponent(m[1]);
			send(200, { session_id: sid, users: this.rosters.get(sid) ?? [] });
		} else if (
			req.method === 'POST' &&
			(m = p.match(/^\/api\/recorder\/agent\/sessions\/([^/]+)\/events$/))
		) {
			const sid = decodeURIComponent(m[1]);
			const body = JSON.parse(raw.toString() || '{}');
			if (!Array.isArray(body.events)) return send(400, { error: 'events' });
			this.events.set(sid, [...(this.events.get(sid) ?? []), ...body.events]);
			send(200, { ok: true, accepted: body.events.length });
		} else if (
			req.method === 'POST' &&
			(m = p.match(/^\/api\/recorder\/agent\/sessions\/([^/]+)\/transcribe$/))
		) {
			if (raw.length > 25 * 1024 * 1024) return send(413, { error: 'too large' });
			this.transcribed.push({
				session: decodeURIComponent(m[1]),
				bytes: raw.length,
				contentType: String(req.headers['content-type']),
				language: url.searchParams.get('language'),
			});
			send(200, this.transcriber(raw, url.searchParams));
		} else if (
			req.method === 'POST' &&
			(m = p.match(/^\/api\/recorder\/agent\/sessions\/([^/]+)\/artifacts$/))
		) {
			const body = JSON.parse(raw.toString() || '{}');
			this.artifacts.push({ session: decodeURIComponent(m[1]), files: body.files });
			send(200, { ok: true });
		} else if (
			req.method === 'GET' &&
			(m = p.match(/^\/api\/recorder\/agent\/sessions\/([^/]+)\/brand$/))
		) {
			this.brandFetches++;
			send(200, this.brands.get(decodeURIComponent(m[1])) ?? { spec: {}, assets: [] });
		} else if (
			req.method === 'GET' &&
			(m = p.match(/^\/api\/recorder\/agent\/assets\/([^/]+)$/))
		) {
			const bytes = this.assets.get(decodeURIComponent(m[1]));
			if (!bytes) return send(404, { error: 'not found' });
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end(bytes);
		} else {
			send(404, { error: 'not found' });
		}
	}
}
