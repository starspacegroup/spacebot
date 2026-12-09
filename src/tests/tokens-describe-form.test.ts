import { describe, expect, it } from 'vitest';
import { describeRule } from '../lib/tokens/describe.js';
import { parseTokenForm } from '../lib/server/token-admin.js';
import { checkRule } from '../lib/tokens/engine.js';

const star = { name: 'Star', plural: 'Stars', emoji: '⭐' };
const rule = (o: any) => (checkRule({ kind: 'message', amount: 1, every: 1, ...o }) as any).value;

describe('describeRule', () => {
	it('reads as a sentence', () => {
		expect(describeRule({ ...rule({}), id: 1 }, star)).toBe('1 ⭐ Star for every message');
		expect(
			describeRule(
				{
					...rule({
						amount: 5,
						every: 10,
						minLength: 20,
						cooldownSeconds: 30,
						dailyCap: 50,
					}),
					id: 1,
				},
				star
			)
		).toBe(
			'5 ⭐ Stars for every 10 messages (at least 20 characters, counted at most once every 30 s, up to 50 a day)'
		);
		expect(
			describeRule(
				{ ...rule({ kind: 'voice', amount: 2, every: 15, dailyCap: 100 }), id: 1 },
				star
			)
		).toBe(
			'2 ⭐ Stars for every 15 minutes in voice (not while alone, not while muted, up to 100 a day)'
		);
	});

	it('names channels when few, counts when many, and says when paused', () => {
		const names = (id: string) => `#${id.slice(-2)}`;
		const only = rule({
			channelMode: 'only',
			channelIds: ['100000000000000011', '100000000000000022'],
		});
		expect(describeRule({ ...only, id: 1 }, star, names)).toBe(
			'1 ⭐ Star for every message in #11, #22'
		);
		const many = rule({
			channelMode: 'except',
			channelIds: Array.from({ length: 5 }, (_, i) => `10000000000000010${i}`),
		});
		expect(describeRule({ ...many, id: 1 }, star, names)).toBe(
			'1 ⭐ Star for every message everywhere except 5 channels'
		);
		expect(describeRule({ ...rule({ enabled: false }), id: 1 }, star)).toMatch(/ - paused$/);
	});
});

describe('parseTokenForm', () => {
	const form = (o: Record<string, string>) => {
		const fd = new FormData();
		for (const [k, v] of Object.entries(o)) fd.append(k, v);
		return fd;
	};

	it('reads a good form', () => {
		const out = parseTokenForm(
			form({
				name: 'Star',
				plural: 'Stars',
				emoji: '⭐',
				enabled: 'on',
				maxBalance: '1000',
				announceMode: 'milestones',
				announceChannelId: '123456789012345678',
				milestones: '100, 500 1000',
				rules: JSON.stringify([
					{ kind: 'message', amount: 1, every: 5 },
					{ id: 7, kind: 'voice', amount: 2, every: 10 },
				]),
			})
		);
		expect(out.settings.ok).toBe(true);
		if (out.settings.ok)
			expect(out.settings.value).toMatchObject({
				maxBalance: 1000,
				milestones: [100, 500, 1000],
				enabled: true,
			});
		expect(out.ruleErrors).toEqual([]);
		expect(out.rules.map((r) => r.id)).toEqual([undefined, 7]);
	});

	it('reports bad settings and bad rules, never throws on junk', () => {
		const bad = parseTokenForm(
			form({ name: '', rules: JSON.stringify([{ kind: 'message', amount: 0, every: 1 }]) })
		);
		expect(bad.settings.ok).toBe(false);
		expect(bad.ruleErrors[0]).toMatch(/rule 1/);
		expect(parseTokenForm(form({ name: 'x', rules: '{not json' })).ruleErrors).toEqual([
			'rules',
		]);
		expect(parseTokenForm(form({ name: 'x', milestones: 'ten' })).settings.ok).toBe(false);
		expect(
			parseTokenForm(
				form({
					name: 'x',
					rules: JSON.stringify(Array(11).fill({ kind: 'message', amount: 1, every: 1 })),
				})
			).ruleErrors
		).toContain('tooMany');
	});
});
