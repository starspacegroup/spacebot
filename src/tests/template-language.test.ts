import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { processTemplate } from '../lib/automation/engine.js';
import {
	MAX_OUTPUT,
	evaluate,
	renderTemplate,
	show,
	splitTemplate,
} from '../lib/automation/template-language.js';

const ctx = {
	user: { name: 'alice jones', id: '42' },
	channel: { name: 'Lounge', count: 3, members: ['Zed', 'alice', 'Bob'] },
	n: 5,
	empty: '',
};
const r = (t: string) => processTemplate(t, ctx);

describe('original behaviour is unchanged', () => {
	it('fills a plain path, keeps a missing one as written, blanks a null', () => {
		expect(r('hi {user.name}!')).toBe('hi alice jones!');
		expect(r('{nope.x}')).toBe('{nope.x}');
		expect(processTemplate('{a.b}', { a: { b: null } })).toBe('');
		expect(r('no braces')).toBe('no braces');
		expect(r('{unclosed')).toBe('{unclosed');
	});

	it('leaves text without braces alone, for any text', () => {
		fc.assert(
			fc.property(
				fc.string().filter((s) => !s.includes('{')),
				(s) => {
					expect(r(s)).toBe(s);
				}
			)
		);
	});
});

describe('filters', () => {
	it('shapes a name', () => {
		expect(r('{user.name | first}')).toBe('alice');
		expect(r('{user.name | first | title}')).toBe('Alice');
		expect(r('{user.name | initials}')).toBe('AJ');
		expect(r('{user.name | word(2)}')).toBe('jones');
		expect(r('{user.name | slug}')).toBe('alice-jones');
		expect(r('{user.name | upper}')).toBe('ALICE JONES');
		expect(r('{user.name | title | suffix("\'s room")}')).toBe("Alice Jones's room");
	});

	it('works on lists', () => {
		expect(r('{channel.members | join(", ")}')).toBe('Zed, alice, Bob');
		expect(r('{channel.members | sort | take(2) | join("+")}')).toBe('alice+Bob');
		expect(r('{channel.members | count}')).toBe('3');
		expect(r('{channel.members | first}')).toBe('Zed');
	});

	it('truncates to a length', () => {
		expect(r('{user.name | truncate(6)}')).toBe('alice…');
		fc.assert(
			fc.property(fc.string(), fc.integer({ min: 0, max: 50 }), (s, n) => {
				const out = show(evaluate(`x | truncate(${n})`, { x: s }));
				expect([...out].length).toBeLessThanOrEqual(
					Math.max(n, [...s].length === 0 ? 0 : n)
				);
			})
		);
	});

	it('has laws: upper and lower are idempotent, trim is idempotent, reverse twice is identity', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 100 }), (s) => {
				const e = (x: string) => show(evaluate(x, { s }));
				expect(e('s | upper | upper')).toBe(e('s | upper'));
				expect(e('s | lower | lower')).toBe(e('s | lower'));
				expect(e('s | trim | trim')).toBe(e('s | trim'));
				expect(e('s | reverse | reverse')).toBe(s);
			})
		);
	});

	it('defaults an empty value', () => {
		expect(r('{empty | default("anon")}')).toBe('anon');
		expect(r('{user.name | default("anon")}')).toBe('alice jones');
		expect(r('{missing | default("anon")}')).toBe('anon');
	});
});

describe('conditions and arithmetic', () => {
	it('chooses with a ternary', () => {
		expect(r('{channel.count > 3 ? "busy" : "chill"}')).toBe('chill');
		expect(r('{channel.count >= 3 ? "busy" : "chill"}')).toBe('busy');
		expect(r('{channel.members | contains("Bob") ? "yes" : "no"}')).toBe('yes');
		expect(r('{n == 5 && user.id == "42" ? "ok" : "no"}')).toBe('ok');
		expect(r('{!(n == 5) ? "a" : "b"}')).toBe('b');
		expect(r('{empty || "fallback"}')).toBe('fallback');
	});

	it('does arithmetic and joins text with +', () => {
		expect(r('{(n + 1) * 2}')).toBe('12');
		expect(r('{n - 7}')).toBe('-2');
		expect(r('{"Lounge (" + channel.count + ")"}')).toBe('Lounge (3)');
		expect(r('{n / 0}')).toBe('0');
	});

	it('addition of two integers is exact and commutative', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: -1e6, max: 1e6 }),
				fc.integer({ min: -1e6, max: 1e6 }),
				(a, b) => {
					expect(show(evaluate('a + b', { a, b }))).toBe(String(a + b));
					expect(show(evaluate('a + b', { a, b }))).toBe(
						show(evaluate('b + a', { a, b }))
					);
				}
			)
		);
	});
});

describe('safety', () => {
	it('leaves an expression it cannot parse as it was written', () => {
		for (const bad of [
			'{a |}',
			'{| upper}',
			'{a ? b}',
			'{(a}',
			'{a | nosuchfilter}',
			'{a $ b}',
			'{"x}',
			'{1 +}',
		]) {
			expect(r(bad)).toBe(bad);
		}
	});

	it('never throws and never exceeds the output cap, for any template', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 400 }), (t) => {
				const out = r(t);
				expect(typeof out).toBe('string');
				expect(out.length).toBeLessThanOrEqual(Math.max(MAX_OUTPUT, t.length));
			}),
			{ numRuns: 500 }
		);
		fc.assert(
			fc.property(fc.stringMatching(/^[a-z0-9 |?:()"'<>=!&+*/,.-]{0,60}$/), (e) => {
				expect(() => renderTemplate(`{${e}}`, ctx, (_p, m) => m)).not.toThrow();
			}),
			{ numRuns: 1000 }
		);
	});

	it('does not reach into the prototype chain', () => {
		expect(r('{constructor}')).toBe('{constructor}');
		expect(r('{user.__proto__.polluted}')).toBe('{user.__proto__.polluted}');
		expect(r('{user.name | constructor}')).toBe('{user.name | constructor}');
		expect(r('{x | toString}')).toBe('{x | toString}');
	});

	it('is bounded: deep nesting and long chains are refused, not run', () => {
		expect(r(`{${'('.repeat(100)}1${')'.repeat(100)}}`)).toContain('(');
		const chain = Array.from({ length: 300 }, () => 'upper').join(' | ');
		expect(r(`{user.name | ${chain}}`)).toContain('upper');
		const big = 'x'.repeat(5000);
		expect(processTemplate(`{v | upper}`, { v: big }).length).toBeLessThanOrEqual(2000);
	});

	it('does not take an apostrophe inside a word for the start of a string', () => {
		expect(r("{ don't post here } {user.id} isn't {user.id}")).toBe(
			"{ don't post here } 42 isn't 42"
		);
		expect(r('{user.name | suffix("\'s room")}')).toBe("alice jones's room");
		expect(r("{missing | default('it''s')}")).toBe("{missing | default('it''s')}");
	});

	it('does not end an expression at a } inside a quoted string', () => {
		expect(splitTemplate('a {x | default("}")} b').map((p) => p.expr)).toEqual([
			undefined,
			'x | default("}")',
			undefined,
		]);
		expect(r('{missing | default("}")}')).toBe('}');
	});
});
