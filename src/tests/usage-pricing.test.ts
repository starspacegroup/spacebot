import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { costOf, micros, priceMicros } from '../lib/db/usage.js';

describe('the price is our cost plus 20%', () => {
	it('works out the examples', () => {
		expect(priceMicros(500)).toBe(600);
		expect(priceMicros(1000)).toBe(1200);
		expect(priceMicros(0)).toBe(0);
		// A cost that does not divide evenly rounds up, never down.
		expect(priceMicros(1)).toBe(2);
		expect(priceMicros(7)).toBe(9);
	});

	it('costs transcription at $0.0005 a minute, rounded up', () => {
		expect(costOf('transcription', 1)).toBe(500);
		expect(costOf('transcription', 180)).toBe(90_000);
		expect(costOf('transcription', 0.001)).toBe(1);
		expect(costOf('transcription', 0)).toBe(0);
		expect(costOf('transcription', -5)).toBe(0);
		expect(costOf('transcription', NaN)).toBe(0);
	});

	it('shows money', () => {
		expect(micros(600)).toBe('$0.0006');
		expect(micros(108_000)).toBe('$0.11');
	});

	it('property: the price is never below cost plus 20%, and never a whole micro above it', () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 10_000_000_000 }), (cost) => {
				const price = priceMicros(cost);
				expect(price * 10).toBeGreaterThanOrEqual(cost * 12);
				expect(price * 10).toBeLessThan(cost * 12 + 10);
				expect(price).toBeGreaterThanOrEqual(cost);
			})
		);
	});

	it('property: a bigger cost never gets a smaller price', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 1e9 }),
				fc.integer({ min: 0, max: 1e9 }),
				(a, b) => {
					const [lo, hi] = a <= b ? [a, b] : [b, a];
					expect(priceMicros(lo)).toBeLessThanOrEqual(priceMicros(hi));
				}
			)
		);
	});

	it('property: garbage in prices at zero', () => {
		fc.assert(
			fc.property(fc.oneof(fc.double({ noInteger: true }), fc.integer({ max: -1 })), (x) => {
				expect(priceMicros(x)).toBe(0);
			})
		);
	});
});

describe('usage accounts: no plan, a switch and a monthly cap', () => {
	const mk = async () => {
		const { d1 } = await import('./helpers/d1-sqlite.js');
		return d1(
			['migrations/0127_release_rooms.sql', 'migrations/0130_release_signature_evidence.sql'],
			{
				'migrations/0127_release_rooms.sql': '-- /release, OFF until',
			}
		);
	};

	it('is off by default, with a $5 cap, and clamps what an owner sets', async () => {
		const u = await import('../lib/db/usage.js');
		const db = await mk();
		expect(await u.getUsageAccount(db, 'g1')).toEqual({ enabled: false, capMicros: 5_000_000 });
		expect(await u.canUseHosted(db, 'g1')).toEqual({ ok: false, reason: 'not_enabled' });
		expect((await u.setUsageAccount(db, 'g1', { capMicros: -5 })).capMicros).toBe(0);
		expect((await u.setUsageAccount(db, 'g1', { capMicros: 9e15 })).capMicros).toBe(
			1_000_000_000
		);
		expect((await u.setUsageAccount(db, 'g1', { capMicros: NaN })).capMicros).toBe(
			1_000_000_000
		);
	});

	it('allows use under the cap, stops at it, and a new month starts again', async () => {
		const u = await import('../lib/db/usage.js');
		const db = await mk();
		const t = Date.UTC(2026, 11, 15) / 1000;
		await u.setUsageAccount(db, 'g1', { enabled: true, capMicros: 1200 });
		expect(await u.canUseHosted(db, 'g1', t)).toEqual({ ok: true });
		await u.recordUsage(db, { guildId: 'g1', kind: 'transcription', quantity: 2, now: t });
		expect(await u.monthSpend(db, 'g1', t)).toBe(1200);
		expect(await u.canUseHosted(db, 'g1', t + 60)).toEqual({
			ok: false,
			reason: 'cap_reached',
		});
		expect((await u.canUseHosted(db, 'g1', Date.UTC(2027, 0, 2) / 1000)).ok).toBe(true);
	});

	it('keeps servers apart', async () => {
		const u = await import('../lib/db/usage.js');
		const db = await mk();
		await u.setUsageAccount(db, 'g1', { enabled: true });
		expect((await u.canUseHosted(db, 'g2')).ok).toBe(false);
	});
});
