/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- these tests drive plain ESM scripts under scripts/recorder-agent, typed by JSDoc only
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	groupCaptions,
	buildSrt,
	buildVtt,
	buildAss,
	assColor,
	CAPTION_LIMITS,
} from '../../scripts/recorder-agent/lib/captions.mjs';

type W = { speaker: string; word: string; start: number; end: number };
const w = (speaker: string, word: string, start: number, end = start + 0.3): W => ({
	speaker,
	word,
	start,
	end,
});

describe('groupCaptions', () => {
	it('groups a short sentence into one caption', () => {
		const caps = groupCaptions([
			w('a', 'Hello', 0),
			w('a', 'there', 0.4),
			w('a', 'friend', 0.8),
		]);
		expect(caps).toHaveLength(1);
		expect(caps[0]).toMatchObject({ speaker: 'a', start: 0, lines: ['Hello there friend'] });
		expect(caps[0].end).toBeCloseTo(1.1);
		expect(caps[0].words).toHaveLength(3);
	});

	it('breaks on a pause longer than 700 ms but not on a shorter one', () => {
		const shortGap = groupCaptions([w('a', 'one', 0, 0.3), w('a', 'two', 0.95, 1.2)]);
		expect(shortGap).toHaveLength(1);
		const longGap = groupCaptions([w('a', 'one', 0, 0.3), w('a', 'two', 1.05, 1.3)]);
		expect(longGap.map((c: any) => c.text)).toEqual(['one', 'two']);
	});

	it('breaks at speaker changes and keeps overlapping speakers in start order', () => {
		const caps = groupCaptions([w('a', 'Hi', 0), w('b', 'Hello', 0.2), w('a', 'again', 0.5)]);
		expect(caps.map((c: any) => `${c.speaker}:${c.text}`)).toEqual([
			'a:Hi',
			'b:Hello',
			'a:again',
		]);
	});

	it('wraps to a second line at 42 characters and starts a new caption after two lines', () => {
		const words = Array.from({ length: 24 }, (_, i) => w('a', 'abcdefgh', i * 0.35)); // 24 x 8 chars
		const caps = groupCaptions(words);
		for (const c of caps) {
			expect(c.lines.length).toBeLessThanOrEqual(2);
			for (const line of c.lines) expect(line.length).toBeLessThanOrEqual(42);
		}
		expect(caps[0].lines[0]).toBe('abcdefgh abcdefgh abcdefgh abcdefgh abcdefgh'.slice(0, 35));
		expect(caps.length).toBeGreaterThan(1);
	});

	it('breaks a caption that would run longer than 6 seconds', () => {
		const words = Array.from({ length: 30 }, (_, i) => w('a', 'ab', i * 0.5, i * 0.5 + 0.4));
		const caps = groupCaptions(words);
		for (const c of caps) expect(c.end - c.start).toBeLessThanOrEqual(6);
		expect(caps.length).toBeGreaterThan(1);
	});

	it('splits a word longer than a line and shortens one longer than 6 s without losing text', () => {
		const long = 'x'.repeat(100);
		const caps = groupCaptions([w('a', long, 0, 30)]);
		expect(caps.flatMap((c: any) => c.words.map((x: any) => x.word)).join('')).toBe(long);
		for (const c of caps) {
			expect(c.end - c.start).toBeLessThanOrEqual(6);
			for (const l of c.lines) expect(l.length).toBeLessThanOrEqual(42);
		}
	});

	it('ignores empty words and sorts input by start time', () => {
		const caps = groupCaptions([w('a', 'second', 0.5), w('a', '  ', 0.2), w('a', 'first', 0)]);
		expect(caps).toHaveLength(1);
		expect(caps[0].text).toBe('first second');
	});

	it('property: limits hold, order is preserved, no word is lost', () => {
		const wordArb = fc.record({
			speaker: fc.constantFrom('a', 'b', 'c'),
			word: fc.string({
				minLength: 1,
				maxLength: 60,
				unit: fc.constantFrom(...'abcdefXYZ0189.!?,'),
			}),
			start: fc.double({ min: 0, max: 200, noNaN: true }),
			dur: fc.double({ min: 0, max: 12, noNaN: true }),
		});
		fc.assert(
			fc.property(fc.array(wordArb, { maxLength: 150 }), (raw) => {
				const input = raw.map((r) => ({
					speaker: r.speaker,
					word: r.word,
					start: r.start,
					end: r.start + r.dur,
				}));
				const caps = groupCaptions(input);
				const sorted = input
					.map((x, i) => ({ x, i }))
					.sort((p, q) => p.x.start - q.x.start || p.i - q.i)
					.map((p) => p.x);

				// No word lost, order kept.
				const outText = caps.flatMap((c: any) => c.words.map((x: any) => x.word)).join('');
				expect(outText).toBe(sorted.map((x) => x.word).join(''));

				let prevStart = -1;
				for (const c of caps) {
					expect(c.lines.length).toBeGreaterThanOrEqual(1);
					expect(c.lines.length).toBeLessThanOrEqual(CAPTION_LIMITS.maxLines);
					for (const line of c.lines) {
						expect(line.length).toBeGreaterThan(0);
						expect(line.length).toBeLessThanOrEqual(CAPTION_LIMITS.maxChars);
					}
					expect(c.end - c.start).toBeLessThanOrEqual(CAPTION_LIMITS.maxDuration + 1e-9);
					expect(c.end).toBeGreaterThanOrEqual(c.start);
					expect(c.start).toBeGreaterThanOrEqual(prevStart);
					prevStart = c.start;
					// Words in one caption: one speaker's, ordered, with no pause beyond the limit.
					for (let i = 1; i < c.words.length; i++) {
						expect(c.words[i].start).toBeGreaterThanOrEqual(c.words[i - 1].start);
						expect(c.words[i].start - c.words[i - 1].end).toBeLessThanOrEqual(
							CAPTION_LIMITS.pause + 1e-9
						);
					}
				}
			}),
			{ numRuns: 300 }
		);
	});
});

describe('caption writers', () => {
	const speakers = {
		a: { name: 'Alice', color: '#FF6B6B' },
		b: { name: 'Bob <b> {x}', color: '#4ECDC4' },
	};
	const caps = groupCaptions([
		w('a', 'Hello', 3661.5, 3662),
		w('a', 'world.', 3662.1, 3662.6),
		w('b', 'Hi & bye', 3663, 3664),
	]);

	it('writes SRT with comma milliseconds and speaker names', () => {
		const srt = buildSrt(caps, speakers);
		expect(srt).toContain('1\n01:01:01,500 --> 01:01:02,600\n[Alice] Hello world.');
		expect(srt).toContain('2\n01:01:03,000');
	});

	it('writes WebVTT with voice tags and escaped text', () => {
		const vtt = buildVtt(caps, speakers);
		expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
		expect(vtt).toContain('01:01:01.500 --> 01:01:02.600\n<v Alice>Hello world.');
		expect(vtt).toContain('<v Bob &lt;b&gt; {x}>Hi &amp; bye');
	});

	it('writes ASS with a coloured style per speaker and a name line', () => {
		const ass = buildAss(caps, speakers, { width: 1920, height: 1080 });
		expect(ass).toContain('PlayResX: 1920');
		expect(ass).toContain(`Style: S0,Sans,54,${assColor('#FF6B6B')}`);
		expect(ass).toContain(`Style: S1,Sans,54,${assColor('#4ECDC4')}`);
		expect(ass).toMatch(
			/Dialogue: 0,1:01:01\.50,1:01:02\.60,S0,,0,0,0,,\{\\b1[^}]*\}Alice\{[^}]*\}\\NHello world\./
		);
		expect(ass).toMatch(/,S1,,0,0,0,,.*Bob <b> \(x\)/);
	});

	it('converts #RRGGBB to ASS BGR order', () => {
		expect(assColor('#112233')).toBe('&H00332211');
		expect(() => assColor('red')).toThrow();
	});

	it('cuts a window and shifts times so a segment file starts at zero', () => {
		const ass = buildAss(caps, speakers, { window: { start: 3662, end: 3700 } });
		const dialogue = ass.split('\n').filter((l: string) => l.startsWith('Dialogue'));
		expect(dialogue).toHaveLength(2);
		expect(dialogue[0]).toContain('Dialogue: 0,0:00:00.00,0:00:00.60');
		expect(dialogue[1]).toContain('Dialogue: 0,0:00:01.00,0:00:02.00');
	});

	it('writes word highlighting when karaoke is on', () => {
		const ass = buildAss(caps, speakers, { karaoke: true });
		expect(ass).toMatch(/\{\\kf\d+\}Hello \{\\kf\d+\}world\./);
	});
});
