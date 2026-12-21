/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck — the agent is plain JavaScript with JSDoc types
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	buildBubbleAss,
	bubbleFit,
	bubbleStates,
} from '../../scripts/recorder-agent/lib/bubbles.mjs';
import { computeLayout } from '../../scripts/recorder-agent/lib/layout.mjs';
import { defaultAvatarUrl, lookupProfile } from '../../scripts/recorder-agent/lib/profile.mjs';

const w = (speaker: string, word: string, start: number, end = start + 0.3) => ({
	speaker,
	word,
	start,
	end,
});
const say = (speaker: string, text: string, start: number, step = 0.3) =>
	text
		.split(' ')
		.map((word, i) => w(speaker, word, start + i * step, start + i * step + step * 0.9));

const FIT = { maxChars: 30, maxLines: 2 };

describe('bubble states', () => {
	it('adds one word at a time, so the box grows and the earlier text does not move', () => {
		const st = bubbleStates(say('a', 'one two three', 1), FIT);
		expect(st.map((s) => s.lines.join('|'))).toEqual(['one', 'one two', 'one two three']);
		expect(st[0].start).toBeCloseTo(1);
		expect(st[1].start).toBeCloseTo(1.3);
		expect(st[0].first && st[2].last).toBe(true);
	});

	it('keeps the line breaks it will end with, so a line never reflows while it fills', () => {
		const text = 'alpha bravo charlie delta echo foxtrot golf hotel';
		const st = bubbleStates(say('a', text, 0), { maxChars: 14, maxLines: 3 });
		for (let i = 1; i < st.length; i++) {
			const prev = st[i - 1].lines;
			const cur = st[i].lines;
			if (!st[i].first)
				expect(cur.slice(0, prev.length - 1)).toEqual(prev.slice(0, prev.length - 1));
		}
	});

	it('states of one speaker never overlap in time', () => {
		const st = bubbleStates(
			[...say('a', 'first thing said here', 0), ...say('a', 'and then more later on', 3)],
			FIT
		);
		for (let i = 1; i < st.length; i++)
			expect(st[i].start).toBeGreaterThanOrEqual(st[i - 1].end - 1e-9);
	});

	it('property: every word is shown, in order, and no state is empty', () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^[a-z]{1,9}$/), { minLength: 1, maxLength: 40 }),
				(words) => {
					const input = words.map((x, i) => w('a', x, i * 0.4));
					const st = bubbleStates(input, { maxChars: 20, maxLines: 2 });
					expect(st.every((s) => s.lines.length > 0 && s.end > s.start)).toBe(true);
					const finals = st
						.filter((s) => s.last)
						.flatMap((s) => s.lines.join(' ').split(' '));
					expect(finals).toEqual(words);
				}
			)
		);
	});
});

describe('bubble ASS', () => {
	const speakers = {
		a: { name: 'Alice', color: '#4ECDC4' },
		b: { name: 'Bob', color: '#FFD166' },
	};
	const layout = computeLayout(1920, 1080, 2);
	const bubbles = { a: layout.tiles[0].bubble, b: layout.tiles[1].bubble };
	const opts = { width: 1920, height: 1080, font: 'Sans' };
	const dialogues = (ass: string) => ass.split('\n').filter((l) => l.startsWith('Dialogue:'));

	it('puts overlapping speakers in their own boxes at the same time', () => {
		const ass = buildBubbleAss(
			[...say('a', 'hello there my friend', 1), ...say('b', 'yes indeed', 1.2)],
			speakers,
			bubbles,
			opts
		);
		const d = dialogues(ass);
		const styles = new Set(d.map((l) => l.split(',')[3]));
		expect(styles).toEqual(new Set(['B0', 'B1']));
		// At 1.7 s both are on screen.
		const at = (t: number) =>
			d.filter((l) => {
				const [s, e] = [l.split(',')[1], l.split(',')[2]].map((x) => {
					const [h, m, sec] = x.split(':');
					return Number(h) * 3600 + Number(m) * 60 + Number(sec);
				});
				return s <= t && t < e;
			});
		expect(new Set(at(1.7).map((l) => l.split(',')[3]))).toEqual(new Set(['B0', 'B1']));
	});

	it('names who is talking, in their colour', () => {
		const ass = buildBubbleAss(say('a', 'hello', 0), speakers, bubbles, opts);
		expect(dialogues(ass)[0]).toContain('Alice');
		expect(dialogues(ass)[0]).toContain('&H');
	});

	it('is placed inside each speaker’s own tile', () => {
		const ass = buildBubbleAss(say('a', 'hello', 0), speakers, bubbles, opts);
		const style = ass
			.split('\n')
			.find((l) => l.startsWith('Style: B0'))!
			.split(',');
		const [marginL, marginR, marginV] = style.slice(-4, -1).map(Number);
		const t = layout.tiles[0];
		expect(marginL).toBeGreaterThanOrEqual(t.x);
		expect(1920 - marginR).toBeLessThanOrEqual(t.x + t.w);
		expect(1080 - marginV).toBeLessThanOrEqual(t.y + t.h);
	});

	it('cuts to a window and shifts it to zero', () => {
		const ass = buildBubbleAss(say('a', 'one two three four', 10), speakers, bubbles, {
			...opts,
			window: { start: 10, end: 11 },
		});
		expect(dialogues(ass)[0]).toContain('Dialogue: 0,0:00:00.00');
	});

	it('drops the name line when the box is too small for two lines', () => {
		expect(bubbleFit({ w: 600, h: 40, size: 28 }).tag).toBe(false);
		expect(bubbleFit({ w: 600, h: 160, size: 28 }).tag).toBe(true);
	});
});

describe('layout with bubbles', () => {
	it.each([1, 2, 3, 4, 6, 9])(
		'%i tiles: bubbles stay inside their tile and below the waveform',
		(n) => {
			for (const [W, H] of [
				[1920, 1080],
				[1080, 1920],
			]) {
				const l = computeLayout(W, H, n);
				for (const t of l.tiles) {
					expect(t.bubble.x).toBeGreaterThanOrEqual(t.x);
					expect(t.bubble.x + t.bubble.w).toBeLessThanOrEqual(t.x + t.w);
					expect(t.bubble.y + t.bubble.h).toBeLessThanOrEqual(t.y + t.h);
					expect(t.bubble.y).toBeGreaterThanOrEqual(t.wave.y + t.wave.h);
					expect(t.name.cy + t.name.size / 2).toBeLessThanOrEqual(t.wave.y + 2);
				}
			}
		}
	);
});

describe('avatars', () => {
	it('falls back to one of Discord’s six default pictures', () => {
		const url = defaultAvatarUrl('293484886726279168');
		expect(url).toMatch(/embed\/avatars\/[0-5]\.png$/);
		expect(defaultAvatarUrl('nope')).toMatch(/avatars\/0\.png$/);
	});

	it('prefers the server picture, then the account picture, then the default', async () => {
		const reply =
			(body: unknown, ok = true) =>
			async () =>
				({ ok, json: async () => body }) as any;
		const base = { botToken: 't', guildId: '1234567890', userId: '293484886726279168' };
		expect(
			(
				await lookupProfile({
					...base,
					fetch: reply({ avatar: 'g1', nick: 'Dave', user: { avatar: 'u1' } }),
				})
			).avatar_url
		).toContain('/guilds/1234567890/users/293484886726279168/avatars/g1.png');
		const acct = await lookupProfile({
			...base,
			fetch: reply({ user: { avatar: 'u1', global_name: 'David' } }),
		});
		expect(acct.avatar_url).toContain('/avatars/293484886726279168/u1.png');
		expect(acct.name).toBe('David');
		expect((await lookupProfile({ ...base, fetch: reply({}, false) })).avatar_url).toMatch(
			/embed\/avatars/
		);
		expect(
			(
				await lookupProfile({
					...base,
					fetch: async () => {
						throw new Error('down');
					},
				})
			).avatar_url
		).toMatch(/embed\/avatars/);
	});
});
