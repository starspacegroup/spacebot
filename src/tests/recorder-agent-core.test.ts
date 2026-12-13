import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM modules without type declarations
import { createRedactor } from '../../scripts/recorder-agent/lib/redact.mjs';
// @ts-expect-error plain ESM
import {
	OggOpusWriter,
	parseOggPages,
	SILENCE_FRAME,
	FLAG_BOS,
	FLAG_EOS,
} from '../../scripts/recorder-agent/lib/ogg.mjs';
// @ts-expect-error plain ESM
import { TrackWriter, IntervalTracker } from '../../scripts/recorder-agent/lib/track.mjs';
// @ts-expect-error plain ESM
import { SessionRecorder, readManifest } from '../../scripts/recorder-agent/lib/session.mjs';
// @ts-expect-error plain ESM
import { FakeVoiceSource, tonePackets } from '../../scripts/recorder-agent/testing/fake-voice.mjs';
// @ts-expect-error plain ESM
import { silentLogger } from '../../scripts/recorder-agent/lib/log.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const ffmpegIt = hasFfmpeg ? it : it.skip;

let tmp: string;
beforeAll(() => {
	const base = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
	fs.mkdirSync(base, { recursive: true });
	tmp = fs.mkdtempSync(path.join(base, 'rr-core-'));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function probeDuration(file: string): number {
	const out = execFileSync('ffprobe', [
		'-v',
		'error',
		'-show_entries',
		'format=duration',
		'-of',
		'default=nw=1:nk=1',
		file,
	]).toString();
	return Number(out.trim()) * 1000;
}

function decodeErrors(file: string): string {
	const r = spawnSync('ffmpeg', [
		'-v',
		'error',
		'-err_detect',
		'crccheck',
		'-i',
		file,
		'-f',
		'null',
		'-',
	]);
	return r.stderr.toString().trim();
}

describe('redactor', () => {
	const redact = createRedactor(['hunter2-secret-value']);
	it('masks a Discord bot token shape', () => {
		const token = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GabcDE', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
		expect(redact(`login with ${token} now`)).not.toContain('abcdefghijklmnopqrstuvwxyz');
		expect(redact(`login with ${token} now`)).toContain('[redacted]');
	});
	it('masks bearer headers and key=value secrets', () => {
		expect(redact('Authorization: Bearer abc123def456ghi789')).not.toContain('abc123def456');
		expect(redact('agent_token=zzzzzzzzzz1234')).not.toContain('zzzzzzzzzz1234');
		expect(redact('{"token":"qwertyuiop12345"}')).not.toContain('qwertyuiop12345');
	});
	it('masks registered exact secrets wherever they appear, including inside errors', () => {
		expect(redact('boom hunter2-secret-value boom')).toBe('boom [redacted] boom');
		expect(redact(new Error('failed for hunter2-secret-value'))).not.toContain('hunter2');
	});
	it('leaves ordinary text alone', () => {
		const text = 'Session 123 recorded 4 speakers in channel 987654321 at 12:30.';
		expect(redact(text)).toBe(text);
	});
});

describe('Ogg Opus writer', () => {
	it('writes valid pages: headers, BOS/EOS, sequence, CRC, at most about one second per page', () => {
		const file = path.join(tmp, 'pages.ogg');
		const w = new OggOpusWriter(file);
		const packets = tonePackets(440, 175); // 3.5 s
		for (const p of packets) w.writePacket(p);
		w.close();
		const pages = parseOggPages(fs.readFileSync(file));
		expect(pages[0].flags & FLAG_BOS).toBe(FLAG_BOS);
		expect(pages[pages.length - 1].flags & FLAG_EOS).toBe(FLAG_EOS);
		expect(pages.every((p: any) => p.crcOk)).toBe(true);
		expect(pages.map((p: any) => p.sequence)).toEqual(pages.map((_: any, i: number) => i));
		expect(new Set(pages.map((p: any) => p.serial)).size).toBe(1);
		const audio = pages.slice(2);
		expect(audio.every((p: any) => p.packets <= 50)).toBe(true);
		expect(audio.length).toBe(4); // 50 + 50 + 50 + 25
		const last = audio[audio.length - 1];
		expect(Number(last.granule)).toBe(312 + 175 * 960);
	});

	ffmpegIt('is accepted by ffprobe and decodes with the CRC checked', () => {
		const file = path.join(tmp, 'tone.ogg');
		const w = new OggOpusWriter(file);
		for (const p of tonePackets(300, 100)) w.writePacket(p);
		w.close();
		expect(decodeErrors(file)).toBe('');
		expect(Math.abs(probeDuration(file) - 2000)).toBeLessThan(100);
	});

	it('closes a stream that never got a packet', () => {
		const file = path.join(tmp, 'empty.ogg');
		new OggOpusWriter(file).close();
		const pages = parseOggPages(fs.readFileSync(file));
		expect(pages[pages.length - 1].flags & FLAG_EOS).toBe(FLAG_EOS);
	});

	it('rejects writes after close', () => {
		const w = new OggOpusWriter(path.join(tmp, 'closed.ogg'));
		w.close();
		expect(() => w.writePacket(SILENCE_FRAME)).toThrow();
	});
});

describe('track timeline and speaking intervals', () => {
	it('merges packets closer than 600 ms and splits at larger gaps', () => {
		const t = new IntervalTracker();
		for (let at = 1000; at < 2000; at += 20) t.add(at); // 1000..2000
		t.add(2500); // gap 500 -> merged
		t.add(3200); // gap 680 -> new interval
		expect(t.list()).toEqual([
			[1000, 2520],
			[3200, 3220],
		]);
	});

	it('does not count the end-of-speech silence marker as speech', () => {
		const file = path.join(tmp, 'marker.ogg');
		const track = new TrackWriter(file);
		track.push(SILENCE_FRAME, 500);
		track.close(1000);
		expect(track.intervals.list()).toEqual([]);
	});

	ffmpegIt('places packets at their arrival time and pads to the full session length', () => {
		const file = path.join(tmp, 'timeline.ogg');
		const track = new TrackWriter(file);
		const tone = tonePackets(500, 25); // 500 ms
		tone.forEach((p: Buffer, i: number) => track.push(p, 2000 + i * 20));
		track.close(5000);
		expect(track.frames).toBe(250);
		expect(decodeErrors(file)).toBe('');
		expect(Math.abs(probeDuration(file) - 5000)).toBeLessThan(100);
		// Silent for the first two seconds, loud in 2.0 to 2.5 s.
		const quiet = volume(file, 0, 1.9);
		const loud = volume(file, 2.05, 0.4);
		expect(quiet).toBeLessThan(-80);
		expect(loud).toBeGreaterThan(-30);
		expect(track.intervals.list()).toEqual([[2000, 2500]]);
	});

	it('keeps memory flat across a three hour timeline', () => {
		const file = path.join(tmp, 'long.ogg');
		const track = new TrackWriter(file);
		const before = process.memoryUsage().heapUsed;
		const threeHours = 3 * 3600 * 1000;
		for (let ms = 0; ms < threeHours; ms += 60_000) track.fillTo(ms);
		track.close(threeHours);
		const grown = process.memoryUsage().heapUsed - before;
		expect(track.frames).toBe(threeHours / 20);
		expect(grown).toBeLessThan(30 * 1024 * 1024);
		expect(fs.statSync(file).size).toBeLessThan(4 * 1024 * 1024);
		const last = parseOggPages(fs.readFileSync(file)).at(-1);
		expect(Number(last.granule)).toBe(312 + (threeHours / 20) * 960);
	});
});

function volume(file: string, from: number, len: number): number {
	const r = spawnSync('ffmpeg', [
		'-hide_banner',
		'-ss',
		String(from),
		'-t',
		String(len),
		'-i',
		file,
		'-af',
		'volumedetect',
		'-f',
		'null',
		'-',
	]);
	const m = r.stderr.toString().match(/max_volume: (-?[\d.]+|-inf) dB/);
	return m ? Number(m[1]) : -Infinity;
}

function setup(roster: any[], extra: Record<string, unknown> = {}) {
	const dir = fs.mkdtempSync(path.join(tmp, 'sess-'));
	const voice = new FakeVoiceSource();
	const events: any[] = [];
	let users = roster;
	const clock = { t: 1_700_000_000_000 };
	const recorder = new SessionRecorder({
		sessionId: 's1',
		guildId: 'g1',
		channelId: 'c1',
		title: 'Test session',
		dir,
		voice,
		client: { queueEvent: (_sid: string, e: any) => events.push(e), flush: async () => ({}) },
		getRoster: async () => ({ users }),
		log: silentLogger(),
		now: () => clock.t,
		tickMs: 0,
		rosterRefreshMs: 0,
		...extra,
	});
	return {
		dir,
		voice,
		events,
		recorder,
		clock,
		setRoster: (u: any[]) => (users = u),
	};
}

describe('session recorder', () => {
	const alice = { user_id: '111', name: 'Alice', avatar_url: null };
	const bob = { user_id: '222', name: 'Bob', avatar_url: 'https://cdn.example/b.png' };

	it('records cleared speakers only: strangers are never subscribed, never written, and are reported', async () => {
		const s = setup([alice]);
		await s.recorder.start();
		const t0 = s.clock.t;
		s.voice.speaking('111');
		s.voice.speaking('999'); // not on the roster
		await new Promise((r) => setTimeout(r, 10));
		expect([...s.voice.subscribed]).toEqual(['111']);
		s.voice.talk('111', { at: t0 + 1000, ms: 600 });
		s.voice.talk('999', { at: t0 + 1000, ms: 600 });
		expect(s.voice.unheard).toBeGreaterThan(0); // the source had audio but nothing asked for it
		s.clock.t = t0 + 4000;
		const manifest = await s.recorder.stop();
		expect(manifest.speakers.map((x: any) => x.user_id)).toEqual(['111']);
		expect(manifest.skipped).toEqual([{ user_id: '999', reason: 'not_on_cleared_roster' }]);
		expect(fs.existsSync(path.join(s.dir, 'tracks', '999.ogg'))).toBe(false);
		expect(fs.existsSync(path.join(s.dir, 'tracks', '111.ogg'))).toBe(true);
		const types = s.events.map((e) => `${e.type}:${e.user_id ?? ''}`);
		expect(types).toContain('speaker_skipped:999');
		expect(types).toContain('speaker_started:111');
		expect(types[0]).toBe('agent_joined:');
		expect(types.at(-1)).toBe('agent_left:');
		expect(types).toContain('recording_stopped:');
	});

	it('drops a packet for an uncleared user even if a source delivers it', async () => {
		const s = setup([alice]);
		await s.recorder.start();
		s.voice.emit('packet', {
			userId: '999',
			packet: tonePackets(440, 1)[0],
			at: s.clock.t + 100,
		});
		const manifest = await s.recorder.stop();
		expect(manifest.speakers).toEqual([]);
		expect(fs.readdirSync(path.join(s.dir, 'tracks'))).toEqual([]);
	});

	it('records nobody when the roster cannot be fetched', async () => {
		const s = setup([], {
			getRoster: async () => {
				throw new Error('server down');
			},
		});
		await s.recorder.start();
		s.voice.speaking('111');
		await new Promise((r) => setTimeout(r, 10));
		expect(s.voice.subscribed.size).toBe(0);
		const manifest = await s.recorder.stop();
		expect(manifest.skipped).toEqual([{ user_id: '111', reason: 'roster_unavailable' }]);
	});

	it('refetches the roster when an unknown speaker starts, so someone who just signed is recorded', async () => {
		const s = setup([alice]);
		await s.recorder.start();
		s.voice.speaking('222');
		await new Promise((r) => setTimeout(r, 10));
		expect(s.voice.subscribed.has('222')).toBe(false);
		s.setRoster([alice, bob]);
		s.clock.t += 5000;
		s.voice.speaking('222');
		await new Promise((r) => setTimeout(r, 10));
		expect(s.voice.subscribed.has('222')).toBe(true);
		const manifest = await s.recorder.stop();
		expect(manifest.speakers.map((x: any) => x.user_id)).toEqual(['222']);
		expect(manifest.skipped).toEqual([]);
	});

	it('stops recording and deletes the track when a speaker leaves the roster', async () => {
		const s = setup([alice, bob]);
		await s.recorder.start();
		s.voice.speaking('222');
		s.voice.speaking('111');
		s.voice.talk('222', { at: s.clock.t + 100, ms: 200 });
		expect(s.voice.subscribed.has('222')).toBe(true);
		s.setRoster([alice]);
		await s.recorder.refreshRoster();
		expect(s.voice.subscribed.has('222')).toBe(false);
		expect(fs.existsSync(path.join(s.dir, 'tracks', '222.ogg'))).toBe(false);
		const manifest = await s.recorder.stop();
		expect(manifest.speakers.map((x: any) => x.user_id)).toEqual(['111']);
		expect(manifest.skipped[0]).toEqual({
			user_id: '222',
			reason: 'signature_no_longer_valid',
		});
	});

	it('refuses a roster user id that could escape the tracks directory', async () => {
		const s = setup([{ user_id: '../evil', name: 'X' }]);
		await s.recorder.start();
		s.voice.speaking('../evil');
		await new Promise((r) => setTimeout(r, 10));
		expect(s.voice.subscribed.size).toBe(0);
		await s.recorder.stop();
		expect(fs.existsSync(path.join(s.dir, 'evil.ogg'))).toBe(false);
	});

	ffmpegIt('writes equal-length tracks and a complete manifest', async () => {
		const s = setup([alice, bob]);
		await s.recorder.start();
		const t0 = s.clock.t;
		s.voice.speaking('111');
		s.voice.talk('111', { at: t0 + 500, ms: 1500, freq: 330 });
		s.clock.t = t0 + 2500;
		s.recorder.tick();
		s.voice.speaking('222'); // joins late: track starts with silence
		s.voice.talk('222', { at: t0 + 3000, ms: 1000, freq: 660 });
		s.clock.t = t0 + 6000;
		const manifest = await s.recorder.stop();
		const onDisk = readManifest(s.dir);
		expect(onDisk).toEqual(manifest);
		expect(manifest).toMatchObject({
			session_id: 's1',
			guild_id: 'g1',
			channel_id: 'c1',
			title: 'Test session',
			duration_ms: 6000,
			started_at: new Date(t0).toISOString(),
			ended_at: new Date(t0 + 6000).toISOString(),
		});
		expect(manifest.speakers[0]).toEqual({
			user_id: '111',
			name: 'Alice',
			avatar_url: null,
			track: 'tracks/111.ogg',
			intervals: [[500, 2000]],
			skipped: false,
		});
		expect(manifest.speakers[1].intervals).toEqual([[3000, 4000]]);
		for (const sp of manifest.speakers) {
			const file = path.join(s.dir, sp.track);
			expect(decodeErrors(file)).toBe('');
			expect(Math.abs(probeDuration(file) - 6000)).toBeLessThan(100);
		}
	});

	it('stops by itself when the channel stays empty', async () => {
		const s = setup([alice], { emptyStopMs: 60_000 });
		await s.recorder.start();
		const stopped = new Promise((r) =>
			s.recorder.once('stopped', (_m: unknown, reason: string) => r(reason))
		);
		s.voice.members(0);
		s.clock.t += 30_000;
		s.recorder.tick();
		expect(s.recorder.running).toBe(true);
		s.voice.members(1); // someone came back: the clock resets
		s.clock.t += 50_000;
		s.recorder.tick();
		expect(s.recorder.running).toBe(true);
		s.voice.members(0);
		s.clock.t += 61_000;
		s.recorder.tick();
		expect(await stopped).toBe('channel_empty');
	});

	it('reports an error event and rethrows when joining fails', async () => {
		const s = setup([alice]);
		s.voice.start = async () => {
			throw new Error('Missing Connect permission');
		};
		await expect(s.recorder.start()).rejects.toThrow('Missing Connect');
		expect(s.events.some((e) => e.type === 'error' && /Connect/.test(e.detail))).toBe(true);
	});
});
