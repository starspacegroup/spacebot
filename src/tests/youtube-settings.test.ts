import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	CATEGORIES,
	DEFAULT_YOUTUBE,
	YT_LIMITS,
	byteLength,
	cleanDescription,
	cleanTitle,
	expandTemplate,
	formatDuration,
	normalizePublishAt,
	normalizeTags,
	normalizeYoutubeSettings,
	publishProblems,
	readYoutubeForm,
	renderTexts,
	tagCost,
	type TemplateContext,
} from '../lib/youtube/settings.js';
import { decryptSecret, encryptSecret, keyBytes } from '../lib/youtube/crypto.js';
import { agentMayMove, safeError, UPLOAD_STATUSES } from '../lib/youtube/status.js';
import { challengeOf, newPkce, signState, verifyState } from '../lib/youtube/oauth-state.js';

const ctx: TemplateContext = {
	title: 'Weekly show',
	startedAt: Date.UTC(2026, 11, 13, 20, 0, 0) / 1000,
	server: 'Star Space',
	speakers: ['Ana', 'Ben'],
	durationSeconds: 3725,
	releaseUrl: 'https://spacebot.example/sign/1/2',
};

describe('normalizeYoutubeSettings', () => {
	it('never throws and always returns something YouTube accepts, whatever it is given', () => {
		fc.assert(
			fc.property(fc.anything(), (raw) => {
				const s = normalizeYoutubeSettings(raw);
				expect(['private', 'unlisted', 'public']).toContain(s.privacy);
				expect(CATEGORIES.some((c) => c.id === s.categoryId)).toBe(true);
				expect(['youtube', 'creativeCommon']).toContain(s.license);
				expect(typeof s.madeForKids).toBe('boolean');
				expect(s.thumbnailSecond).toBeGreaterThanOrEqual(0);
				expect(s.thumbnailSecond).toBeLessThanOrEqual(YT_LIMITS.thumbSecondMax);
				if (s.publishAt) expect(s.privacy).toBe('private');
			})
		);
	});

	it('drops keys it does not know', () => {
		const s: any = normalizeYoutubeSettings({
			privacy: 'public',
			evil: 'x',
			__proto__: { a: 1 },
			constructor: 1,
		});
		expect(s.evil).toBeUndefined();
		expect(Object.keys(s).sort()).toEqual(Object.keys(DEFAULT_YOUTUBE).sort());
		expect(s.privacy).toBe('public');
	});

	it('is idempotent: normalising twice changes nothing', () => {
		fc.assert(
			fc.property(
				fc.record({
					titleTemplate: fc.string(),
					descriptionTemplate: fc.string(),
					tags: fc.array(fc.string()),
					privacy: fc.string(),
					publishAt: fc.string(),
					thumbnailSecond: fc.oneof(fc.integer(), fc.double(), fc.string()),
					outputs: fc.array(fc.string()),
				}),
				(raw) => {
					const once = normalizeYoutubeSettings(raw);
					expect(normalizeYoutubeSettings(once)).toEqual(once);
				}
			)
		);
	});

	it('keeps a schedule only for private videos, as ISO UTC', () => {
		const at = '2030-01-02T03:04:05+02:00';
		expect(normalizeYoutubeSettings({ privacy: 'private', publishAt: at }).publishAt).toBe(
			'2030-01-02T01:04:05.000Z'
		);
		expect(normalizeYoutubeSettings({ privacy: 'public', publishAt: at }).publishAt).toBeNull();
		expect(
			normalizeYoutubeSettings({ privacy: 'private', publishAt: 'next tuesday' }).publishAt
		).toBeNull();
		expect(normalizePublishAt('')).toBeNull();
	});

	it('clamps the thumbnail second and the lists', () => {
		expect(normalizeYoutubeSettings({ thumbnailSecond: -4 }).thumbnailSecond).toBe(0);
		expect(normalizeYoutubeSettings({ thumbnailSecond: 1e12 }).thumbnailSecond).toBe(
			YT_LIMITS.thumbSecondMax
		);
		expect(
			normalizeYoutubeSettings({ outputs: ['video16x9', 'audio', 'video16x9', 'video9x16'] })
				.outputs
		).toEqual(['video16x9', 'video9x16']);
		expect(normalizeYoutubeSettings({ playlistId: 'PL abc/../' }).playlistId).toBeNull();
		expect(normalizeYoutubeSettings({ playlistId: 'PLabc_123-x' }).playlistId).toBe(
			'PLabc_123-x'
		);
		expect(normalizeYoutubeSettings({ defaultLanguage: 'en-US' }).defaultLanguage).toBe(
			'en-US'
		);
		expect(normalizeYoutubeSettings({ defaultLanguage: '<script>' }).defaultLanguage).toBe('');
	});
});

describe('tags', () => {
	it('property: never over the 500 character budget, no duplicates, no angle brackets', () => {
		fc.assert(
			fc.property(fc.array(fc.string({ maxLength: 120 }), { maxLength: 300 }), (raw) => {
				const tags = normalizeTags(raw);
				const total =
					tags.reduce((n, t) => n + tagCost(t), 0) + Math.max(0, tags.length - 1);
				expect(total).toBeLessThanOrEqual(YT_LIMITS.tagsTotal);
				expect(new Set(tags.map((t) => t.toLowerCase())).size).toBe(tags.length);
				for (const t of tags) {
					expect(t).not.toMatch(/[<>]/);
					expect(Array.from(t).length).toBeLessThanOrEqual(YT_LIMITS.tagLength);
					expect(Array.from(t).length).toBeGreaterThanOrEqual(2);
				}
			})
		);
	});

	it('reads a comma or line separated string and dedupes ignoring case', () => {
		expect(normalizeTags('Show, show, <b>live</b>\npodcast ,x')).toEqual([
			'Show',
			'blive/b',
			'podcast',
		]);
	});

	it('counts a tag with a space as two more characters', () => {
		expect(tagCost('ab cd')).toBe(7);
		expect(tagCost('abcd')).toBe(4);
	});
});

describe('title and description rules', () => {
	it('property: a title is at most 100 characters with no < or >', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 400 }), (raw) => {
				const t = cleanTitle(raw);
				expect(Array.from(t).length).toBeLessThanOrEqual(100);
				expect(t).not.toMatch(/[<>]/);
			})
		);
	});

	it('property: a description is at most 5000 bytes and cuts no character in half', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 6000, unit: 'binary' }), (raw) => {
				const d = cleanDescription(raw);
				expect(byteLength(d)).toBeLessThanOrEqual(YT_LIMITS.descriptionBytes);
				expect(d).not.toMatch(/[<>]/);
				expect(d).not.toContain('�');
			})
		);
		expect(byteLength(cleanDescription('é'.repeat(4000)))).toBeLessThanOrEqual(5000);
	});
});

describe('templates', () => {
	it('fills every token', () => {
		const out = expandTemplate(
			'{title} | {date} | {server} | {speakers} | {duration} | {release_url}',
			ctx
		);
		expect(out).toBe(
			'Weekly show | 2026-12-13 | Star Space | Ana, Ben | 1:02:05 | https://spacebot.example/sign/1/2'
		);
	});

	it('does not expand a token that a value contains, and leaves unknown ones', () => {
		const out = expandTemplate('{title} {nope}', { ...ctx, title: '{server}' });
		expect(out).toBe('{server} {nope}');
	});

	it('property: whatever the names are, the rendered texts obey YouTube limits', () => {
		fc.assert(
			fc.property(
				fc.string(),
				fc.string(),
				fc.array(fc.string(), { maxLength: 40 }),
				(title, server, speakers) => {
					const out = renderTexts(DEFAULT_YOUTUBE, { ...ctx, title, server, speakers });
					expect(Array.from(out.title).length).toBeLessThanOrEqual(100);
					expect(out.title.length).toBeGreaterThan(0);
					expect(byteLength(out.description)).toBeLessThanOrEqual(5000);
					expect(out.title + out.description).not.toMatch(/[<>]/);
				}
			)
		);
	});

	it('formats durations', () => {
		expect(formatDuration(65)).toBe('1:05');
		expect(formatDuration(3725)).toBe('1:02:05');
		expect(formatDuration(-3)).toBe('0:00');
		expect(formatDuration(NaN)).toBe('0:00');
	});
});

describe('the form', () => {
	const form = (o: Record<string, string | string[]>) => {
		const fd = new FormData();
		for (const [k, v] of Object.entries(o))
			for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
		return fd;
	};
	const now = Math.floor(Date.now() / 1000);

	it('requires an explicit made-for-kids answer', () => {
		const missing = readYoutubeForm(form({ titleTemplate: 'x', outputs: ['video16x9'] }));
		expect(missing.errors).toContain('madeForKidsRequired');
		const bad = readYoutubeForm(form({ titleTemplate: 'x', madeForKids: 'maybe' }));
		expect(bad.errors).toContain('madeForKidsRequired');
		const no = readYoutubeForm(form({ titleTemplate: 'x', madeForKids: 'no' }));
		expect(no.errors).not.toContain('madeForKidsRequired');
		expect(no.value.madeForKids).toBe(false);
		expect(
			readYoutubeForm(form({ titleTemplate: 'x', madeForKids: 'yes' })).value.madeForKids
		).toBe(true);
	});

	it('refuses a schedule that is not private or not in the future', () => {
		const future = new Date((now + 86400) * 1000).toISOString();
		const past = new Date((now - 86400) * 1000).toISOString();
		const ok = readYoutubeForm(
			form({ titleTemplate: 'x', madeForKids: 'no', privacy: 'private', publishAt: future })
		);
		expect(ok.errors).toEqual([]);
		expect(ok.value.publishAt).toBe(future);
		expect(
			readYoutubeForm(
				form({
					titleTemplate: 'x',
					madeForKids: 'no',
					privacy: 'public',
					publishAt: future,
				})
			).errors
		).toContain('publishAtNeedsPrivate');
		expect(
			readYoutubeForm(
				form({ titleTemplate: 'x', madeForKids: 'no', privacy: 'private', publishAt: past })
			).errors
		).toContain('publishAtPast');
		expect(
			readYoutubeForm(
				form({
					titleTemplate: 'x',
					madeForKids: 'no',
					privacy: 'private',
					publishAt: 'soon',
				})
			).errors
		).toContain('publishAtBad');
	});

	it('reads switches as off when they are not in the form', () => {
		const r = readYoutubeForm(form({ titleTemplate: 'x', madeForKids: 'no' }));
		expect(r.value.embeddable).toBe(false);
		expect(r.value.captions).toBe(false);
		const on = readYoutubeForm(
			form({ titleTemplate: 'x', madeForKids: 'no', embeddable: 'on', captions: 'on' })
		);
		expect(on.value.embeddable).toBe(true);
		expect(on.value.captions).toBe(true);
	});

	it('publishProblems needs an output and a title', () => {
		expect(publishProblems({ ...DEFAULT_YOUTUBE, outputs: [] }, null, now)).toContain(
			'noOutput'
		);
		expect(publishProblems({ ...DEFAULT_YOUTUBE, titleTemplate: '' }, null, now)).toContain(
			'noTitle'
		);
		expect(publishProblems(DEFAULT_YOUTUBE, null, now)).toEqual([]);
	});
});

describe('token encryption', () => {
	const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

	it('round trips, and the stored text is not the token', async () => {
		const token = '1//0gSecretRefreshTokenValue';
		const stored = await encryptSecret(key, token, 'yt:1:UC1');
		expect(stored.startsWith('v1.')).toBe(true);
		expect(stored).not.toContain(token);
		expect(stored).not.toContain(Buffer.from(token).toString('base64'));
		expect(await decryptSecret(key, stored, 'yt:1:UC1')).toBe(token);
	});

	it('property: any text round trips and two encryptions differ', async () => {
		await fc.assert(
			fc.asyncProperty(fc.string({ minLength: 1, maxLength: 300 }), async (text) => {
				const a = await encryptSecret(key, text, 'x');
				const b = await encryptSecret(key, text, 'x');
				expect(a).not.toBe(b);
				expect(await decryptSecret(key, a, 'x')).toBe(text);
			}),
			{ numRuns: 40 }
		);
	});

	it('does not decrypt for another row, another key or damaged text', async () => {
		const stored = await encryptSecret(key, 'secret-value', 'yt:1:UC1');
		expect(await decryptSecret(key, stored, 'yt:2:UC1')).toBeNull();
		const other = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
		expect(await decryptSecret(other, stored, 'yt:1:UC1')).toBeNull();
		expect(await decryptSecret(key, stored.slice(0, -4) + 'AAAA', 'yt:1:UC1')).toBeNull();
		expect(await decryptSecret(key, 'garbage', 'yt:1:UC1')).toBeNull();
		expect(await decryptSecret(key, '', 'yt:1:UC1')).toBeNull();
	});

	it('only accepts a 32 byte key', () => {
		expect(keyBytes(key)).not.toBeNull();
		expect(keyBytes('short')).toBeNull();
		expect(keyBytes(undefined)).toBeNull();
		expect(keyBytes(Buffer.alloc(16).toString('base64'))).toBeNull();
	});
});

describe('OAuth state and PKCE', () => {
	const secret = 'a-session-secret-that-is-long-enough-1234';
	const input = { uid: '111111111111111111', gid: '900000000000000001', challenge: 'abc' };

	it('verifies what it signed, bound to the user and the server', async () => {
		const state = await signState(input, secret, 1000);
		const p = await verifyState(state, secret, 1001);
		expect(p).toMatchObject({ uid: input.uid, gid: input.gid, cc: 'abc' });
	});

	it('refuses a tampered, foreign, expired or malformed state', async () => {
		const state = await signState(input, secret, 1000);
		const [v, body, sig] = state.split('.');
		const forged = Buffer.from(
			JSON.stringify({
				...JSON.parse(Buffer.from(body, 'base64url').toString()),
				uid: '222222222222222222',
			})
		).toString('base64url');
		expect(await verifyState(`${v}.${forged}.${sig}`, secret, 1001)).toBeNull();
		expect(await verifyState(state, 'another-secret-another-secret-0000', 1001)).toBeNull();
		expect(await verifyState(state, secret, 1000 + 601)).toBeNull();
		expect(await verifyState(`${v}.${body}.${sig.slice(0, -2)}AA`, secret, 1001)).toBeNull();
		for (const junk of ['', 'x', 'a.b', 'yt1..', null, undefined, 'yt1.' + body])
			expect(await verifyState(junk as any, secret, 1001)).toBeNull();
	});

	it('property: flipping any character of the state breaks it', async () => {
		const state = await signState(input, secret, 1000);
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 0, max: state.length - 1 }), async (i) => {
				const c = state[i] === 'A' ? 'B' : 'A';
				const tampered = state.slice(0, i) + c + state.slice(i + 1);
				if (tampered === state) return;
				const r = await verifyState(tampered, secret, 1001);
				// A flipped character in the base64 padding bits can decode to the same bytes; otherwise it must fail.
				if (r) expect(r).toEqual(await verifyState(state, secret, 1001));
			}),
			{ numRuns: 60 }
		);
	});

	it('PKCE: the challenge is the S256 of the verifier', async () => {
		const { verifier, challenge } = await newPkce();
		expect(verifier.length).toBeGreaterThanOrEqual(43);
		expect(await challengeOf(verifier)).toBe(challenge);
		expect(await challengeOf(verifier + 'x')).not.toBe(challenge);
	});
});

describe('the upload state machine', () => {
	it('never goes backwards and ends stay ended', () => {
		for (const from of UPLOAD_STATUSES) {
			for (const to of UPLOAD_STATUSES) {
				const ok = agentMayMove(from, to);
				if (['done', 'failed', 'cancelled', 'deleted'].includes(from))
					expect(ok, `${from} -> ${to}`).toBe(false);
				if (to === 'approved' || to === 'deleted')
					expect(ok, `${from} -> ${to}`).toBe(false);
			}
		}
		expect(agentMayMove('approved', 'uploading')).toBe(true);
		expect(agentMayMove('uploading', 'uploading')).toBe(true);
		expect(agentMayMove('uploading', 'processing')).toBe(true);
		expect(agentMayMove('processing', 'uploading')).toBe(false);
		expect(agentMayMove('processing', 'done')).toBe(true);
		expect(agentMayMove('approved', 'done')).toBe(false);
	});

	it('safeError strips tokens and upload addresses', () => {
		const out = safeError(
			'failed Bearer ya29.a0AfH6SMBxxxxxxxxxxxxxxxx at https://www.googleapis.com/upload/youtube/v3/videos?upload_id=ABCDEFsecret&part=snippet and 1//0gRefreshTokenXXXXXXXXXXXX'
		);
		expect(out).not.toContain('ya29');
		expect(out).not.toContain('ABCDEFsecret');
		expect(out).not.toContain('1//0g');
		expect(safeError('x'.repeat(1000)).length).toBe(300);
	});
});
