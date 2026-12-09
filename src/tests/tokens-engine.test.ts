import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	applyDelta,
	checkRule,
	checkToken,
	emptyProgress,
	milestonesCrossed,
	renderAnnouncement,
	shouldAnnounce,
	step,
	utcDay,
	type Event,
	type Progress,
	type Rule,
} from '../lib/tokens/engine.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);

const rule = (over: Partial<Rule> = {}): Rule => ({
	id: 1,
	kind: 'message',
	enabled: true,
	amount: 1,
	every: 1,
	cooldownSeconds: 0,
	dailyCap: null,
	minLength: 0,
	skipAlone: true,
	skipMuted: true,
	channelMode: 'all',
	channelIds: [],
	excludedRoleIds: [],
	...over,
});
const msg = (now: number, over: Partial<Extract<Event, { kind: 'message' }>> = {}): Event => ({
	kind: 'message',
	channelId: '100000000000000001',
	length: 20,
	roleIds: [],
	now,
	...over,
});
const voice = (now: number, over: Partial<Extract<Event, { kind: 'voice' }>> = {}): Event => ({
	kind: 'voice',
	channelId: '100000000000000002',
	alone: false,
	muted: false,
	roleIds: [],
	now,
	...over,
});

function run(r: Rule, events: Event[]) {
	let p: Progress = emptyProgress();
	let total = 0;
	for (const ev of events) {
		const out = step(r, p, ev);
		p = out.progress;
		total += out.award;
	}
	return { p, total };
}

describe('step', () => {
	it('awards every N messages', () => {
		const r = rule({ every: 3, amount: 5 });
		const { total } = run(
			r,
			Array.from({ length: 7 }, (_, i) => msg(T0 + i))
		);
		expect(total).toBe(10); // 7 messages -> 2 awards of 5
	});

	it('ignores short messages, other channels and excluded roles', () => {
		const r = rule({
			minLength: 10,
			channelMode: 'only',
			channelIds: ['100000000000000001'],
			excludedRoleIds: ['300000000000000003'],
		});
		expect(run(r, [msg(T0, { length: 3 })]).total).toBe(0);
		expect(run(r, [msg(T0, { channelId: '100000000000000009' })]).total).toBe(0);
		expect(run(r, [msg(T0, { roleIds: ['300000000000000003'] })]).total).toBe(0);
		expect(run(r, [msg(T0)]).total).toBe(1);
	});

	it('the cooldown makes a fast burst count once', () => {
		const r = rule({ cooldownSeconds: 60 });
		const burst = Array.from({ length: 20 }, (_, i) => msg(T0 + i * 1000));
		expect(run(r, burst).total).toBe(1);
		expect(run(r, [msg(T0), msg(T0 + 61_000)]).total).toBe(2);
	});

	it('the daily cap holds, and the next UTC day opens again', () => {
		const r = rule({ amount: 4, dailyCap: 10 });
		const day1 = Array.from({ length: 10 }, (_, i) => msg(T0 + i));
		const day2 = Array.from({ length: 10 }, (_, i) => msg(T0 + DAY + i));
		const { total } = run(r, [...day1, ...day2]);
		expect(total).toBe(20); // 4 + 4 + 2 (cap) each day
	});

	it('voice: counts minutes, skips alone and muted', () => {
		const r = rule({ kind: 'voice', every: 10, amount: 2 });
		const mins = (n: number, over = {}) =>
			Array.from({ length: n }, (_, i) => voice(T0 + i * 60_000, over));
		expect(run(r, mins(25)).total).toBe(4);
		expect(run(r, mins(25, { alone: true })).total).toBe(0);
		expect(run(r, mins(25, { muted: true })).total).toBe(0);
		expect(run({ ...r, skipAlone: false }, mins(25, { alone: true })).total).toBe(4);
	});

	it('a disabled rule and a different kind earn nothing', () => {
		expect(run(rule({ enabled: false }), [msg(T0)]).total).toBe(0);
		expect(run(rule({ kind: 'voice' }), [msg(T0)]).total).toBe(0);
	});

	it('a clock that goes backwards never opens a second daily allowance', () => {
		const r = rule({ dailyCap: 1 });
		const { total } = run(r, [msg(T0 + DAY), msg(T0), msg(T0 + 1), msg(T0 + DAY + 5)]);
		expect(total).toBe(1);
	});

	it('does not change the progress it was given', () => {
		const p = { ...emptyProgress(), counter: 2, day: utcDay(T0) };
		const copy = JSON.stringify(p);
		step(rule({ every: 5 }), p, msg(T0));
		expect(JSON.stringify(p)).toBe(copy);
	});

	const arbRule = fc
		.record({
			amount: fc.integer({ min: 1, max: 50 }),
			every: fc.integer({ min: 1, max: 12 }),
			cooldownSeconds: fc.integer({ min: 0, max: 120 }),
			dailyCap: fc.option(fc.integer({ min: 1, max: 100 }), { nil: null }),
			minLength: fc.integer({ min: 0, max: 30 }),
		})
		.map((o) => rule(o));
	const arbEvents = fc
		.array(
			fc.record({
				dt: fc.integer({ min: 0, max: 3 * 3_600_000 }),
				length: fc.integer({ min: 0, max: 40 }),
			}),
			{ maxLength: 200 }
		)
		.map((list) => list.map((e) => msg(T0 + e.dt, { length: e.length })));

	it('property: a day never earns more than the daily cap, and awards are never negative', () => {
		fc.assert(
			fc.property(arbRule, arbEvents, (r, events) => {
				const sorted = [...events].sort((a, b) => a.now - b.now);
				const perDay = new Map<string, number>();
				let p: Progress = emptyProgress();
				for (const ev of sorted) {
					const out = step(r, p, ev);
					p = out.progress;
					expect(out.award).toBeGreaterThanOrEqual(0);
					expect(out.award).toBeLessThanOrEqual(r.amount);
					const d = utcDay(ev.now);
					perDay.set(d, (perDay.get(d) ?? 0) + out.award);
				}
				if (r.dailyCap !== null)
					for (const v of perDay.values()) expect(v).toBeLessThanOrEqual(r.dailyCap);
			})
		);
	});

	it('property: with no cooldown, cap or minimum, N messages earn floor(N/every)*amount', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 20 }),
				fc.integer({ min: 1, max: 20 }),
				fc.integer({ min: 0, max: 300 }),
				(every, amount, n) => {
					const { total } = run(
						rule({ every, amount }),
						Array.from({ length: n }, (_, i) => msg(T0 + i))
					);
					expect(total).toBe(Math.floor(n / every) * amount);
				}
			)
		);
	});

	it('property: progress counters stay below `every`', () => {
		fc.assert(
			fc.property(arbRule, arbEvents, (r, events) => {
				let p: Progress = emptyProgress();
				for (const ev of [...events].sort((a, b) => a.now - b.now)) {
					p = step(r, p, ev).progress;
					expect(p.counter).toBeLessThan(r.every);
				}
			})
		);
	});
});

describe('applyDelta', () => {
	it('never goes below 0 or above the cap, and reports what moved', () => {
		expect(applyDelta(5, 5, -10, null)).toEqual({ balance: 0, lifetime: 5, applied: -5 });
		expect(applyDelta(95, 95, 20, 100)).toEqual({ balance: 100, lifetime: 100, applied: 5 });
		expect(applyDelta(3, 3, 4, null)).toEqual({ balance: 7, lifetime: 7, applied: 4 });
	});

	it('property: balance in [0, cap]; balance changes by exactly applied; lifetime only grows', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 1000 }),
				fc.integer({ min: -2000, max: 2000 }),
				fc.option(fc.integer({ min: 1000, max: 5000 }), { nil: null }),
				(balance, delta, max) => {
					const out = applyDelta(balance, balance + 7, delta, max);
					expect(out.balance).toBeGreaterThanOrEqual(0);
					if (max !== null) expect(out.balance).toBeLessThanOrEqual(max);
					expect(out.balance - balance).toBe(out.applied);
					expect(out.lifetime).toBeGreaterThanOrEqual(balance + 7);
				}
			)
		);
	});
});

describe('milestones and announcements', () => {
	it('milestonesCrossed only counts going up', () => {
		expect(milestonesCrossed(90, 250, [100, 200, 500])).toEqual([100, 200]);
		expect(milestonesCrossed(100, 110, [100])).toEqual([]);
		expect(milestonesCrossed(300, 10, [100, 200])).toEqual([]);
	});

	it('shouldAnnounce follows the mode', () => {
		const t = { announceMode: 'milestones' as const, milestones: [100] };
		expect(shouldAnnounce(t, 99, 100)).toBe(true);
		expect(shouldAnnounce(t, 100, 105)).toBe(false);
		expect(shouldAnnounce({ ...t, announceMode: 'every' }, 1, 2)).toBe(true);
		expect(shouldAnnounce({ ...t, announceMode: 'off' }, 1, 200)).toBe(false);
		expect(shouldAnnounce({ ...t, announceMode: 'every' }, 5, 5)).toBe(false);
	});

	it('renders the template with the language, and a token name cannot ping', () => {
		const out = renderAnnouncement(
			'{user.mention} got {amount} {amount == 1 ? token.name : token.plural}: {balance} {token.emoji}',
			{
				userId: '123456789012345678',
				userName: 'ann',
				token: { name: 'Star', plural: 'Stars', emoji: '⭐' },
				amount: 3,
				balance: 12,
				reason: 'message',
			}
		);
		expect(out).toBe('<@123456789012345678> got 3 Stars: 12 ⭐');
	});
});

describe('checkRule and checkToken', () => {
	const good = { kind: 'message', amount: 2, every: 10 };

	it('accepts a plain rule and fills defaults', () => {
		const r: any = checkRule(good);
		expect(r.ok).toBe(true);
		expect(r.value).toMatchObject({
			cooldownSeconds: 0,
			dailyCap: null,
			channelMode: 'all',
			enabled: true,
		});
	});

	it('rejects out-of-range and malformed rules', () => {
		for (const bad of [
			{ ...good, amount: 0 },
			{ ...good, amount: 1.5 },
			{ ...good, every: 10_001 },
			{ kind: 'voice', amount: 1, every: 1_441 },
			{ ...good, kind: 'reaction' },
			{ ...good, dailyCap: 0 },
			{ ...good, channelMode: 'only', channelIds: [] },
			{ ...good, channelMode: 'only', channelIds: ['not-an-id'] },
			{ ...good, excludedRoleIds: ['1'] },
			null,
		]) {
			expect(checkRule(bad).ok).toBe(false);
		}
	});

	it('property: whatever checkRule accepts is inside the limits', () => {
		fc.assert(
			fc.property(
				fc.record({
					kind: fc.constantFrom('message', 'voice', 'x'),
					amount: fc.integer({ min: -5, max: 20_000 }),
					every: fc.integer({ min: -5, max: 20_000 }),
					cooldownSeconds: fc.integer({ min: -5, max: 100_000 }),
					dailyCap: fc.option(fc.integer({ min: -5, max: 2_000_000 }), { nil: null }),
				}),
				(input) => {
					const r = checkRule(input);
					if (!r.ok) return;
					expect(r.value.amount).toBeGreaterThanOrEqual(1);
					expect(r.value.amount).toBeLessThanOrEqual(10_000);
					expect(r.value.every).toBeGreaterThanOrEqual(1);
					expect(r.value.every).toBeLessThanOrEqual(
						r.value.kind === 'voice' ? 1440 : 10_000
					);
					expect(r.value.cooldownSeconds).toBeLessThanOrEqual(86_400);
				}
			)
		);
	});

	it('checks tokens: names, caps, announcements', () => {
		const ok: any = checkToken({ name: 'Star', emoji: '⭐' });
		expect(ok.ok).toBe(true);
		expect(ok.value).toMatchObject({ plural: 'Star', announceMode: 'off', maxBalance: null });
		expect(checkToken({ name: '' }).ok).toBe(false);
		expect(checkToken({ name: 'x'.repeat(33) }).ok).toBe(false);
		expect(checkToken({ name: 'Star', maxBalance: 0 }).ok).toBe(false);
		// announcing needs somewhere to announce to
		expect(checkToken({ name: 'Star', announceMode: 'every' }).ok).toBe(false);
		expect(checkToken({ name: 'Star', announceMode: 'every', dmMember: true }).ok).toBe(true);
		const withChannel: any = checkToken({
			name: 'Star',
			announceMode: 'milestones',
			announceChannelId: '123456789012345678',
			milestones: [500, 100, 100],
		});
		expect(withChannel.value.milestones).toEqual([100, 500]);
		expect(checkToken({ name: 'Star', milestones: [0] }).ok).toBe(false);
	});
});
