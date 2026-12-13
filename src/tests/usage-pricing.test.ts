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
