/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- drives plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
/**
 * The agent's YouTube uploader against a FAKE YouTube on a local port (never Google): chunking,
 * resuming after a dropped connection, 308 answers, 5xx retries, and memory use on a big file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
	CHUNK_UNIT,
	YoutubeError,
	addToPlaylist,
	buildMetadata,
	insertCaptions,
	legalChunk,
	nextOffset,
	setThumbnail,
	uploadVideo,
} from '../../scripts/recorder-agent/lib/youtube.mjs';
import {
	YoutubeUploader,
	describeFailure,
} from '../../scripts/recorder-agent/lib/youtube-runner.mjs';
import { createLogger } from '../../scripts/recorder-agent/lib/log.mjs';
import { createRedactor } from '../../scripts/recorder-agent/lib/redact.mjs';
import { normalizeConfig } from '../../scripts/recorder-agent/lib/config.mjs';
import { main as runCli } from '../../scripts/recorder-agent/cli.mjs';
import { FakeYoutube } from './helpers/fake-youtube.js';

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-youtube-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let yt: FakeYoutube;
beforeEach(async () => {
	yt = await new FakeYoutube().listen();
});
afterEach(() => yt.close());

const randomFile = (name: string, bytes: number) => {
	const file = path.join(tmp, name);
	fs.writeFileSync(file, crypto.randomBytes(bytes));
	return file;
};
const sha = (file: string) =>
	crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sleeps: number[] = [];
const common = (file: string, over: any = {}) => ({
	file,
	metadata: buildMetadata({
		title: 'T',
		description: 'D',
		privacy: 'private',
		made_for_kids: false,
	}),
	getToken: async () => 'ya29.fake-token-for-tests',
	uploadUrl: yt.uploadUrl,
	chunkSize: 256 * 1024,
	backoffMs: 10,
	sleep: async (ms: number) => void sleeps.push(ms),
	...over,
});

describe('chunk sizes and the Range header', () => {
	it('rounds to a multiple of 256 KiB, never below one unit', () => {
		expect(legalChunk(1)).toBe(CHUNK_UNIT);
		expect(legalChunk(8 * 1024 * 1024)).toBe(8 * 1024 * 1024);
		expect(legalChunk(300_000)).toBe(CHUNK_UNIT);
		expect(legalChunk(NaN)).toBe(8 * 1024 * 1024);
		for (const n of [1, 262_143, 262_144, 999_999, 5_000_000])
			expect(legalChunk(n) % CHUNK_UNIT).toBe(0);
	});
	it('reads the next byte from Range', () => {
		expect(nextOffset('bytes=0-524287')).toBe(524288);
		expect(nextOffset(null)).toBe(0);
		expect(nextOffset('garbage')).toBe(0);
	});
});

describe('the resumable upload', () => {
	it('starts a session with the metadata and sends the file in chunks that make up the file', async () => {
		sleeps.length = 0;
		const file = randomFile('a.mp4', 1_300_000);
		const progress: number[] = [];
		const video = await uploadVideo(
			common(file, { notifySubscribers: true, onProgress: (s: number) => progress.push(s) })
		);
		expect(video.id).toBe('FAKEvideo01');
		// The session start: JSON metadata and the size and type of the file.
		const start = yt.starts[0];
		expect(start.query.get('uploadType')).toBe('resumable');
		expect(start.query.get('part')).toBe('snippet,status');
		expect(start.query.get('notifySubscribers')).toBe('true');
		expect(start.headers['x-upload-content-length']).toBe('1300000');
		expect(start.headers['x-upload-content-type']).toBe('video/mp4');
		expect(start.headers.authorization).toBe('Bearer ya29.fake-token-for-tests');
		expect(start.body.status.selfDeclaredMadeForKids).toBe(false);
		// Each piece is a multiple of 256 KiB (except the last) and the ranges are contiguous.
		expect(yt.puts).toHaveLength(Math.ceil(1_300_000 / 262_144));
		yt.puts.slice(0, -1).forEach((p) => expect(p.bytes).toBe(262_144));
		expect(yt.puts[0].range).toBe('bytes 0-262143/1300000');
		expect(yt.puts.at(-1)!.range).toBe('bytes 1048576-1299999/1300000');
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
		expect(progress.at(-1)).toBe(1_300_000);
		expect(progress).toEqual([...progress].sort((a, b) => a - b));
		expect(sleeps).toEqual([]);
	});

	it('a file smaller than one chunk goes in one piece', async () => {
		const file = randomFile('small.mp4', 5000);
		await uploadVideo(common(file));
		expect(yt.puts).toHaveLength(1);
		expect(yt.puts[0].range).toBe('bytes 0-4999/5000');
	});

	it('resumes after the connection drops: asks YouTube how much it has, then sends the rest', async () => {
		const file = randomFile('drop.mp4', 1_000_000);
		yt.script.push({ on: 'put', nth: 2, do: 'drop' });
		const video = await uploadVideo(common(file));
		expect(video.id).toBe('FAKEvideo01');
		expect(yt.statusQueries).toBeGreaterThanOrEqual(1);
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
		// Nothing was sent twice and nothing skipped (the fake refuses a non-contiguous chunk).
		expect(yt.received).toBe(1_000_000);
	});

	it('goes on from what YouTube says it has when it kept only part of a chunk (308 with a short Range)', async () => {
		const file = randomFile('partial.mp4', 1_000_000);
		yt.script.push({ on: 'put', nth: 1, do: 'partial' });
		await uploadVideo(common(file));
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
		// The first chunk was resent from where YouTube stopped.
		expect(yt.puts[1].range).toBe('bytes 131072-393215/1000000');
	});

	it('retries a 5xx with growing waits and then succeeds', async () => {
		sleeps.length = 0;
		const file = randomFile('5xx.mp4', 600_000);
		yt.script.push({ on: 'put', nth: 1, do: '503' }, { on: 'put', nth: 2, do: '503' });
		await uploadVideo(common(file));
		expect(sleeps).toEqual([10, 20]);
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
	});

	it('retries starting the session on a 5xx too', async () => {
		sleeps.length = 0;
		const file = randomFile('start5xx.mp4', 5000);
		yt.script.push({ on: 'start', nth: 1, do: '503' });
		await uploadVideo(common(file));
		expect(sleeps).toEqual([10]);
		expect(yt.starts).toHaveLength(1);
	});

	it('gives up after its retries and says so, without a token in the message', async () => {
		const file = randomFile('giveup.mp4', 5000);
		for (let i = 1; i <= 5; i++) yt.script.push({ on: 'put', nth: i, do: '503' });
		const err: any = await uploadVideo(common(file, { retries: 2 })).catch((e) => e);
		expect(err).toBeInstanceOf(YoutubeError);
		expect(err.status).toBe(503);
		expect(err.message).not.toContain('ya29');
	});

	it('does not retry a refusal (4xx): the reason reaches the caller', async () => {
		const file = randomFile('refuse.mp4', 5000);
		yt.script.push({ on: 'put', nth: 1, do: '400' });
		const err: any = await uploadVideo(common(file)).catch((e) => e);
		expect(err.permanent).toBe(true);
		expect(err.status).toBe(400);
		expect(err.reason).toBe('invalidRequest');
		expect(yt.puts).toHaveLength(1);
	});

	it('asks for a new token on a 401 and carries on', async () => {
		const file = randomFile('401.mp4', 600_000);
		yt.script.push({ on: 'put', nth: 2, do: '401' });
		const asked: boolean[] = [];
		let current = 'ya29.first';
		await uploadVideo(
			common(file, {
				getToken: async (force?: boolean) => {
					asked.push(!!force);
					if (force) current = 'ya29.second';
					return current;
				},
			})
		);
		expect(asked).toContain(true);
		expect(yt.puts.at(-1)!.auth).toBe('Bearer ya29.second');
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
	});

	it('starts again when the session address has expired (404)', async () => {
		const file = randomFile('expire.mp4', 600_000);
		yt.script.push({ on: 'put', nth: 2, do: 'expire' });
		const saved: (string | null)[] = [];
		await uploadVideo(common(file, { session: { save: (u: string | null) => saved.push(u) } }));
		expect(yt.starts).toHaveLength(2);
		expect(saved.filter(Boolean)).toHaveLength(2);
		expect(yt.received).toBe(600_000); // the second session got the whole file
	});

	it('resumes a saved session address after a restart', async () => {
		const file = randomFile('restart.mp4', 800_000);
		let uri: string | null = null;
		yt.afterChunk = async (n) => {
			if (n === 2) throw new Error('unused');
		};
		yt.afterChunk = null;
		const ctl = new AbortController();
		yt.afterChunk = (n) => {
			if (n === 2) ctl.abort();
		};
		const first: any = await uploadVideo(
			common(file, { signal: ctl.signal, session: { save: (u: string | null) => (uri = u) } })
		).catch((e) => e);
		expect(first.reason).toBe('cancelled');
		expect(uri).toBeTruthy();
		const before = yt.received;
		yt.afterChunk = null;
		const video = await uploadVideo(common(file, { session: { uri, save: () => {} } }));
		expect(video.id).toBe('FAKEvideo01');
		expect(yt.starts).toHaveLength(1);
		expect(yt.received).toBe(800_000);
		expect(before).toBeLessThan(800_000);
		expect(crypto.createHash('sha256').update(yt.data).digest('hex')).toBe(sha(file));
	});

	it('refuses an empty file', async () => {
		const file = path.join(tmp, 'empty.mp4');
		fs.writeFileSync(file, '');
		await expect(uploadVideo(common(file))).rejects.toThrow(/empty/);
	});

	it('never holds a big file in memory: 96 MiB is read 2 MiB at a time and never in one piece', async () => {
		const file = path.join(tmp, 'big.mp4');
		const size = 96 * 1024 * 1024;
		fs.writeFileSync(file, '');
		fs.truncateSync(file, size); // sparse: reads as zeros, costs no disk
		yt.keep = false;
		// Watch every read the uploader makes of the file.
		const reads: number[] = [];
		const realOpen = fs.promises.open;
		const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: any[]) => {
			const fh: any = await (realOpen as any)(...args);
			const read = fh.read.bind(fh);
			fh.read = (buf: Buffer, off: number, len: number, pos: number) => {
				reads.push(len);
				return read(buf, off, len, pos);
			};
			return fh;
		});
		const whole = vi.spyOn(fs.promises, 'readFile');
		const wholeSync = vi.spyOn(fs, 'readFileSync');
		try {
			await uploadVideo(common(file, { chunkSize: 2 * 1024 * 1024 }));
		} finally {
			open.mockRestore();
			whole.mockRestore();
		}
		expect(yt.received).toBe(size);
		expect(yt.puts).toHaveLength(48);
		expect(Math.max(...yt.puts.map((p) => p.bytes))).toBe(2 * 1024 * 1024);
		expect(reads).toHaveLength(48);
		expect(Math.max(...reads)).toBe(2 * 1024 * 1024);
		expect(whole).not.toHaveBeenCalled();
		expect(wholeSync.mock.calls.filter((c) => String(c[0]) === file)).toEqual([]);
		wholeSync.mockRestore();
	}, 60_000);
});

describe('the metadata sent to YouTube', () => {
	it('carries every setting and always answers made-for-kids', () => {
		const m = buildMetadata({
			title: 'A <b>title',
			description: 'd',
			tags: ['x1'],
			category_id: '27',
			privacy: 'private',
			publish_at: '2030-01-01T00:00:00.000Z',
			made_for_kids: true,
			embeddable: false,
			public_stats_viewable: false,
			license: 'creativeCommon',
			default_language: 'es',
			default_audio_language: 'en',
		});
		expect(m).toEqual({
			snippet: {
				title: 'A btitle',
				description: 'd',
				tags: ['x1'],
				categoryId: '27',
				defaultLanguage: 'es',
				defaultAudioLanguage: 'en',
			},
			status: {
				privacyStatus: 'private',
				publishAt: '2030-01-01T00:00:00.000Z',
				selfDeclaredMadeForKids: true,
				embeddable: false,
				publicStatsViewable: false,
				license: 'creativeCommon',
			},
		});
	});
	it('sends no schedule for a video that is not private, and private when privacy is unknown', () => {
		expect(
			buildMetadata({ privacy: 'public', publish_at: '2030-01-01T00:00:00.000Z' }).status
				.publishAt
		).toBeUndefined();
		expect(buildMetadata({ privacy: 'weird' }).status.privacyStatus).toBe('private');
		expect(buildMetadata({}).status.selfDeclaredMadeForKids).toBe(false);
	});
});

describe('thumbnail, captions and playlist', () => {
	it('sets the thumbnail, and explains a refusal from an unverified channel', async () => {
		await setThumbnail({
			videoId: 'v1',
			image: Buffer.from([1, 2, 3]),
			mime: 'image/jpeg',
			token: 't',
			base: yt.uploadUrl,
		});
		expect(yt.thumbs[0]).toMatchObject({ videoId: 'v1', type: 'image/jpeg', bytes: 3 });
		yt.thumbStatus = 403;
		const err: any = await setThumbnail({
			videoId: 'v1',
			image: Buffer.from([1]),
			mime: 'image/png',
			token: 't',
			base: yt.uploadUrl,
		}).catch((e) => e);
		expect(err.message).toMatch(/must be verified/);
	});
	it('uploads an SRT as a multipart caption track', async () => {
		await insertCaptions({
			videoId: 'v1',
			srt: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHi\n'),
			language: 'en',
			name: 'English',
			token: 'ya29.x',
			base: yt.uploadUrl,
		});
		const c = yt.captions[0];
		expect(c.auth).toBe('Bearer ya29.x');
		expect(c.text).toContain(
			'"snippet":{"videoId":"v1","language":"en","name":"English","isDraft":false}'
		);
		expect(c.text).toContain('00:00:00,000 --> 00:00:01,000');
	});
	it('adds the video to a playlist', async () => {
		await addToPlaylist({ videoId: 'v1', playlistId: 'PL1', token: 't', api: yt.apiUrl });
		expect(yt.playlistItems[0]).toEqual({
			snippet: { playlistId: 'PL1', resourceId: { kind: 'youtube#video', videoId: 'v1' } },
		});
	});
});

// ---- The uploader, with a fake SpaceBot ----------------------------------------------------

function fakeSpaceBot(uploads: any[]) {
	const reports: { id: string; body: any }[] = [];
	let tokenCalls = 0;
	const state = { cancel: false, expiresIn: 3600 };
	const client = {
		baseUrl: 'https://spacebot.test',
		token: 'sbra_fake',
		async request(method: string, p: string, o: any = {}) {
			if (p === '/api/recorder/agent/youtube/pending') return { uploads };
			if (p === '/api/recorder/agent/youtube/token') {
				tokenCalls++;
				return {
					access_token: `ya29.fake-live-token-${tokenCalls}`,
					expires_at: Math.floor(Date.now() / 1000) + state.expiresIn,
					expires_in: state.expiresIn,
				};
			}
			const m = /uploads\/(\d+)\/status$/.exec(p);
			if (m) {
				reports.push({ id: m[1], body: o.json });
				return { ok: true, cancel: state.cancel };
			}
			throw new Error(`unexpected ${method} ${p}`);
		},
	};
	return { client, reports, state, tokenCalls: () => tokenCalls };
}

function sessionDir(name: string, withVideo = true) {
	const dir = path.join(tmp, `out-${name}`, 'session-77');
	fs.mkdirSync(dir, { recursive: true });
	if (withVideo) fs.writeFileSync(path.join(dir, 'video-16x9.mp4'), crypto.randomBytes(700_000));
	return dir;
}
const approvedItem = (over: any = {}) => ({
	id: 5,
	session_id: 77,
	output: 'video16x9',
	title: 'Episode 1',
	description: 'About it',
	tags: ['a1'],
	category_id: '22',
	privacy: 'private',
	publish_at: null,
	made_for_kids: false,
	embeddable: true,
	public_stats_viewable: true,
	license: 'youtube',
	notify_subscribers: false,
	thumbnail: { mode: 'none', second: 5, custom: false },
	captions: { enabled: false, language: 'en', name: 'English' },
	playlist_id: null,
	...over,
});
function uploaderFor(name: string, items: any[], over: any = {}) {
	const sb = fakeSpaceBot(items);
	const lines: string[] = [];
	const redact = createRedactor();
	const log = createLogger({ redact, level: 'debug', write: (l) => lines.push(l) });
	const config = normalizeConfig({
		output_dir: path.join(tmp, `out-${name}`),
		youtube: { chunk_mb: 0.25 },
	});
	const up = new YoutubeUploader({
		client: sb.client,
		config,
		log,
		fetch: globalThis.fetch,
		sleep: async () => {},
		uploadUrl: yt.uploadUrl,
		apiUrl: yt.apiUrl,
		extractFrame: async (_f: string, second: number, out: string) => {
			fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, second & 255]));
		},
		...over,
	});
	return { up, sb, lines, config };
}

describe('the uploader', () => {
	it('uploads what SpaceBot approved, reports each step, and finishes with the thumbnail, captions and playlist', async () => {
		const dir = sessionDir('full');
		fs.writeFileSync(
			path.join(dir, 'captions.srt'),
			'1\n00:00:00,000 --> 00:00:01,000\nHello\n'
		);
		const item = approvedItem({
			thumbnail: { mode: 'frame', second: 9, custom: false },
			captions: { enabled: true, language: 'es', name: 'Español' },
			playlist_id: 'PLabc',
		});
		const { up, sb, lines } = uploaderFor('full', [item]);
		expect(await up.tick()).toBe(1);
		const statuses = sb.reports.map((r) => r.body.status);
		expect(statuses[0]).toBe('uploading');
		expect(statuses).toContain('processing');
		expect(statuses.at(-1)).toBe('done');
		expect(sb.reports.at(-1).body).toMatchObject({ status: 'done', video_id: 'FAKEvideo01' });
		expect(yt.starts[0].body.snippet.title).toBe('Episode 1');
		expect(yt.thumbs[0].videoId).toBe('FAKEvideo01');
		expect(yt.captions[0].text).toContain('"language":"es"');
		expect(yt.playlistItems[0].snippet.playlistId).toBe('PLabc');
		// The saved resume state is gone, and no token reached the log.
		expect(fs.readdirSync(dir).filter((f) => f.startsWith('.youtube'))).toEqual([]);
		expect(lines.join('\n')).not.toMatch(/ya29|sbra_fake/);
		expect(yt.puts.every((p) => p.auth.startsWith('Bearer ya29.fake-live-token-'))).toBe(true);
	});

	it('a thumbnail refusal is a note on the upload, not a failure', async () => {
		sessionDir('thumb');
		yt.thumbStatus = 403;
		const { up, sb } = uploaderFor('thumb', [
			approvedItem({ thumbnail: { mode: 'frame', second: 1, custom: false } }),
		]);
		await up.tick();
		const last = sb.reports.at(-1).body;
		expect(last.status).toBe('done');
		expect(last.error).toMatch(/thumbnail: .*verified/);
	});

	it('fetches a thumbnail the host chose from SpaceBot', async () => {
		sessionDir('custom');
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
		const f = async (url: any, init: any) =>
			String(url).startsWith('https://spacebot.test/')
				? new Response(png, { headers: { 'Content-Type': 'image/png' } })
				: fetch(url, init);
		const { up } = uploaderFor(
			'custom',
			[approvedItem({ thumbnail: { mode: 'upload', second: 5, custom: true } })],
			{ fetch: f }
		);
		await up.tick();
		expect(yt.thumbs[0]).toMatchObject({ type: 'image/png', bytes: png.length });
	});

	it('reports a failure with a safe message, and the upload can be retried later', async () => {
		sessionDir('fail');
		yt.script.push({ on: 'start', nth: 1, do: '400' });
		const { up, sb, lines } = uploaderFor('fail', [approvedItem()]);
		await up.tick();
		const last = sb.reports.at(-1).body;
		expect(last.status).toBe('failed');
		expect(last.error).toMatch(/400/);
		expect(lines.join('\n')).not.toContain('ya29');
	});

	it('explains a used-up quota', () => {
		expect(
			describeFailure(new YoutubeError('x', { status: 403, reason: 'uploadLimitExceeded' }))
		).toMatch(/quota is used up/);
		expect(describeFailure(Object.assign(new Error('x'), { status: 409 }))).toMatch(
			/connected again/
		);
	});

	it('reports a missing file as failed, and never uploads an output that is not a video', async () => {
		sessionDir('missing', false);
		const { up, sb } = uploaderFor('missing', [
			approvedItem(),
			approvedItem({ id: 6, output: 'audio' }),
		]);
		await up.tick();
		expect(sb.reports.map((r) => r.body.status)).toEqual(['failed', 'failed']);
		expect(sb.reports[0].body.error).toMatch(/video-16x9.mp4 is not in/);
		expect(sb.reports[1].body.error).toMatch(/cannot be uploaded to YouTube/);
		expect(yt.starts).toEqual([]);
	});

	it('refuses ids that could walk out of the session folder', async () => {
		const { up, sb } = uploaderFor('trav', [approvedItem({ session_id: '../../etc' })]);
		await up.tick();
		expect(sb.reports[0].body.status).toBe('failed');
		expect(yt.starts).toEqual([]);
	});

	it('--dry-run sends nothing: no token, no status, no upload', async () => {
		sessionDir('dry');
		const { up, sb, lines, config } = uploaderFor('dry', [approvedItem()], { dryRun: true });
		expect(await up.tick()).toBe(1);
		expect(sb.reports).toEqual([]);
		expect(sb.tokenCalls()).toBe(0);
		expect(yt.starts).toEqual([]);
		expect(lines.join('\n')).toMatch(/\[dry run\] upload 5: video-16x9.mp4/);
		expect(config.youtube.enabled).toBe(true);
	});

	it('stops and reports cancelled when SpaceBot says the host cancelled', async () => {
		sessionDir('cancel');
		const { up, sb } = uploaderFor('cancel', [approvedItem()]);
		sb.state.cancel = true;
		await up.tick();
		const last = sb.reports.at(-1).body;
		expect(last.status).toBe('cancelled');
		expect(yt.starts).toEqual([]);
	});

	it('asks for a new token five minutes before the old one expires', async () => {
		const { up, sb } = uploaderFor('tok', []);
		let t = Date.now();
		up.now = () => t;
		const get = up.tokenSource('5');
		const a = await get();
		expect(await get()).toBe(a);
		expect(sb.tokenCalls()).toBe(1);
		t += 3600_000 - 6 * 60_000; // six minutes left: still fine
		expect(await get()).toBe(a);
		t += 90_000; // four and a half minutes left: refresh
		const b = await get();
		expect(b).not.toBe(a);
		expect(sb.tokenCalls()).toBe(2);
		expect(await get(true)).not.toBe(b);
	});

	it('does not run two passes at once', async () => {
		sessionDir('busy');
		const { up } = uploaderFor('busy', [approvedItem()]);
		const [a, b] = await Promise.all([up.tick(), up.tick()]);
		expect([a, b].sort()).toEqual([0, 1]);
	});

	it('after a crash that left a video id, finishes the follow-up steps without uploading again', async () => {
		const dir = sessionDir('crash');
		fs.writeFileSync(path.join(dir, 'captions.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHi\n');
		fs.writeFileSync(
			path.join(dir, '.youtube-5.json'),
			JSON.stringify({ videoId: 'FAKEvideo01' })
		);
		const { up, sb } = uploaderFor('crash', [
			approvedItem({ captions: { enabled: true, language: 'en', name: 'English' } }),
		]);
		await up.tick();
		expect(yt.starts).toEqual([]);
		expect(yt.captions).toHaveLength(1);
		expect(sb.reports.at(-1).body).toMatchObject({ status: 'done', video_id: 'FAKEvideo01' });
	});
});

describe('config and the CLI', () => {
	it('has YouTube on by default and validates the chunk size', () => {
		const c = normalizeConfig({});
		expect(c.youtube).toEqual({ enabled: true, chunk_mb: 8 });
		expect(normalizeConfig({ youtube: { enabled: false } }).youtube.enabled).toBe(false);
		expect(() => normalizeConfig({ youtube: { chunk_mb: 0 } })).toThrow(/chunk_mb/);
		expect(() => normalizeConfig({ youtube: { chunk_mb: 9999 } })).toThrow(/chunk_mb/);
	});

	it('upload --dry-run lists the approved uploads of a session folder and sends nothing', async () => {
		const dir = sessionDir('cli');
		fs.writeFileSync(
			path.join(dir, 'manifest.json'),
			JSON.stringify({ session_id: '77', speakers: [] })
		);
		const calls: string[] = [];
		const fakeFetch = async (url: any, init: any = {}) => {
			calls.push(`${init.method ?? 'GET'} ${new URL(String(url)).pathname}`);
			if (String(url).endsWith('/youtube/pending'))
				return Response.json({
					uploads: [approvedItem(), approvedItem({ id: 9, session_id: 78 })],
				});
			return Response.json({});
		};
		const out: string[] = [];
		const err: string[] = [];
		const cfg = path.join(tmp, 'cli-config.yaml');
		fs.writeFileSync(
			cfg,
			`server_url: https://spacebot.test\noutput_dir: ${path.join(tmp, 'out-cli')}\n`
		);
		const code = await runCli(['upload', dir, '--dry-run', '--config', cfg], {
			env: { SPACEBOT_AGENT_TOKEN: 'sbra_' + 'x'.repeat(43), PATH: process.env.PATH },
			stdout: (s: string) => out.push(s),
			stderr: (s: string) => err.push(s),
			fetch: fakeFetch,
		}).catch((e) => e);
		expect(String(err.join('') || code)).not.toMatch(/Error/);
		expect(calls).toEqual(['GET /api/recorder/agent/youtube/pending']);
		expect(out.join('')).toMatch(/1 upload would run. Nothing was sent./);
		expect(yt.starts).toEqual([]);
	});

	it('upload says what to do when nothing is approved', async () => {
		const dir = sessionDir('cli2');
		fs.writeFileSync(
			path.join(dir, 'manifest.json'),
			JSON.stringify({ session_id: '77', speakers: [] })
		);
		const out: string[] = [];
		const cfg = path.join(tmp, 'cli-config2.yaml');
		fs.writeFileSync(
			cfg,
			`server_url: https://spacebot.test\noutput_dir: ${path.join(tmp, 'out-cli2')}\n`
		);
		await runCli(['upload', dir, '--config', cfg], {
			env: { SPACEBOT_AGENT_TOKEN: 'sbra_' + 'x'.repeat(43), PATH: process.env.PATH },
			stdout: (s: string) => out.push(s),
			stderr: () => {},
			fetch: async () => Response.json({ uploads: [] }),
		});
		expect(out.join('')).toMatch(/Nothing is approved/);
	});

	it('upload refuses the audio mix', async () => {
		const dir = sessionDir('cli3');
		fs.writeFileSync(
			path.join(dir, 'manifest.json'),
			JSON.stringify({ session_id: '77', speakers: [] })
		);
		const err: string[] = [];
		const code = await runCli(['upload', dir, '--output', 'audio'], {
			env: { PATH: process.env.PATH },
			stdout: () => {},
			stderr: (s: string) => err.push(s),
		});
		expect(code).toBe(2);
		expect(err.join('')).toMatch(/audio mix cannot go to YouTube/);
	});
});
