/**
 * A fake of YouTube's upload endpoints on a local HTTP port (never Google): the resumable video
 * upload, thumbnails.set, captions.insert and playlistItems.insert. It checks the protocol rules
 * (contiguous chunks, Content-Range) and can misbehave on a script: drop the connection, answer
 * 5xx or 4xx, accept only part of a chunk, forget the session.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

export type Misbehave =
	| { on: 'put'; nth: number; do: 'drop' | '503' | '400' | '401' | 'partial' | 'expire' }
	| { on: 'start'; nth: number; do: '503' | '400' };

export class FakeYoutube {
	server: http.Server;
	base = '';
	script: Misbehave[] = [];
	starts: { headers: http.IncomingHttpHeaders; query: URLSearchParams; body: any }[] = [];
	puts: { range: string; bytes: number; auth: string }[] = [];
	statusQueries = 0;
	received = 0;
	hash = crypto.createHash('sha256');
	sessions = new Set<string>();
	videoId = 'FAKEvideo01';
	thumbs: {
		videoId: string | null;
		type: string | undefined;
		bytes: number;
		auth: string | undefined;
	}[] = [];
	captions: { auth: string | undefined; text: string }[] = [];
	playlistItems: any[] = [];
	thumbStatus = 200;
	/** Called after each chunk is stored (tests use it to act mid-upload). */
	afterChunk: ((n: number) => Promise<void> | void) | null = null;
	/** Keep the bytes? Off for big files. */
	keep = true;
	chunks: Buffer[] = [];
	private putCount = 0;
	private startCount = 0;

	constructor() {
		this.server = http.createServer((req, res) => void this.handle(req, res));
	}

	async listen() {
		await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
		this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		return this;
	}
	get uploadUrl() {
		return `${this.base}/upload/youtube/v3`;
	}
	get apiUrl() {
		return `${this.base}/youtube/v3`;
	}
	close() {
		this.server.closeAllConnections?.();
		return new Promise<void>((r) => this.server.close(() => r()));
	}
	get data() {
		return Buffer.concat(this.chunks);
	}

	private pick(on: 'put' | 'start', n: number) {
		const i = this.script.findIndex((s) => s.on === on && s.nth === n);
		return i >= 0 ? this.script.splice(i, 1)[0] : null;
	}

	private async body(
		req: http.IncomingMessage,
		keep: boolean
	): Promise<{ size: number; buf: Buffer | null }> {
		let size = 0;
		const parts: Buffer[] = [];
		for await (const c of req) {
			size += (c as Buffer).length;
			if (keep) parts.push(c as Buffer);
		}
		return { size, buf: keep ? Buffer.concat(parts) : null };
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
		const url = new URL(req.url ?? '/', this.base);
		const send = (status: number, body: unknown = '', headers: Record<string, string> = {}) => {
			res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
			res.end(typeof body === 'string' ? body : JSON.stringify(body));
		};
		if (req.method === 'POST' && url.pathname === '/upload/youtube/v3/videos') {
			const { buf } = await this.body(req, true);
			const bad = this.pick('start', ++this.startCount);
			if (bad)
				return send(Number(bad.do), {
					error: { message: `scripted ${bad.do}`, errors: [{ reason: 'scripted' }] },
				});
			const meta = JSON.parse(buf!.toString('utf8'));
			this.starts.push({ headers: req.headers, query: url.searchParams, body: meta });
			const id = crypto.randomBytes(6).toString('hex');
			this.sessions.add(id);
			// A new session starts empty.
			this.received = 0;
			this.chunks = [];
			this.hash = crypto.createHash('sha256');
			return send(200, '', { Location: `${this.base}/session/${id}` });
		}
		if (req.method === 'PUT' && url.pathname.startsWith('/session/')) {
			const id = url.pathname.slice('/session/'.length);
			const range = String(req.headers['content-range'] ?? '');
			const total = Number(/\/(\d+)$/.exec(range)?.[1] ?? 0);
			if (!this.sessions.has(id)) {
				await this.body(req, false);
				return send(404, { error: { message: 'session gone' } });
			}
			if (/^bytes \*\//.test(range)) {
				await this.body(req, false);
				this.statusQueries++;
				if (this.received >= total && total > 0)
					return send(201, { id: this.videoId, status: { uploadStatus: 'uploaded' } });
				return this.received === 0
					? send(308)
					: send(308, '', { Range: `bytes=0-${this.received - 1}` });
			}
			const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
			if (!m) {
				await this.body(req, false);
				return send(400, { error: { message: 'bad Content-Range' } });
			}
			const [from, to] = [Number(m[1]), Number(m[2])];
			const n = ++this.putCount;
			const act = this.pick('put', n);
			if (act?.do === 'drop') {
				// Take some of the body, then cut the connection with no answer.
				await new Promise<void>((r) => {
					let seen = 0;
					req.on('data', (c) => {
						seen += c.length;
						if (seen > 1000) r();
					});
					req.on('end', () => r());
				});
				req.socket.destroy();
				return;
			}
			const { size, buf } = await this.body(req, this.keep);
			this.puts.push({ range, bytes: size, auth: String(req.headers.authorization ?? '') });
			if (act?.do === '503') return send(503, { error: { message: 'backend unavailable' } });
			if (act?.do === '400')
				return send(400, {
					error: { message: 'bad request', errors: [{ reason: 'invalidRequest' }] },
				});
			if (act?.do === '401') return send(401, { error: { message: 'invalid credentials' } });
			if (act?.do === 'expire') {
				this.sessions.delete(id);
				return send(404, { error: { message: 'session gone' } });
			}
			if (from !== this.received)
				return send(400, {
					error: { message: `not contiguous: have ${this.received}, got ${from}` },
				});
			if (size !== to - from + 1)
				return send(400, {
					error: { message: 'Content-Length does not match Content-Range' },
				});
			let take = size;
			if (act?.do === 'partial') take = Math.floor(size / 2);
			if (buf) {
				const kept = buf.subarray(0, take);
				this.chunks.push(kept);
				this.hash.update(kept);
			}
			this.received += take;
			await this.afterChunk?.(n);
			if (this.received >= total)
				return send(201, { id: this.videoId, status: { uploadStatus: 'uploaded' } });
			return send(308, '', { Range: `bytes=0-${this.received - 1}` });
		}
		if (req.method === 'POST' && url.pathname === '/upload/youtube/v3/thumbnails/set') {
			const { size } = await this.body(req, false);
			this.thumbs.push({
				videoId: url.searchParams.get('videoId'),
				type: req.headers['content-type'],
				bytes: size,
				auth: req.headers.authorization,
			});
			if (this.thumbStatus !== 200)
				return send(this.thumbStatus, {
					error: {
						message: 'The authenticated user cannot upload custom video thumbnails.',
						errors: [{ reason: 'forbidden' }],
					},
				});
			return send(200, { items: [] });
		}
		if (req.method === 'POST' && url.pathname === '/upload/youtube/v3/captions') {
			const { buf } = await this.body(req, true);
			this.captions.push({ auth: req.headers.authorization, text: buf!.toString('utf8') });
			return send(200, { id: 'cap1' });
		}
		if (req.method === 'POST' && url.pathname === '/youtube/v3/playlistItems') {
			const { buf } = await this.body(req, true);
			this.playlistItems.push(JSON.parse(buf!.toString('utf8')));
			return send(200, { id: 'pli1' });
		}
		return send(404, { error: { message: 'unknown' } });
	}
}
