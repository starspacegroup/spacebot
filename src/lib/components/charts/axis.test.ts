import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { axisLabels, axisTicks, labelIndices } from './axis.js';

describe('axisTicks', () => {
	it('gives whole, distinct, in-range values for counts', () => {
		fc.assert(
			fc.property(fc.nat(100000), fc.integer({ min: 1, max: 100000 }), (min, range) => {
				const ticks = axisTicks(min, range, true);
				expect(ticks[0]).toBe(min);
				expect(ticks.length).toBeLessThanOrEqual(5);
				expect(ticks.every((t) => Number.isInteger(t) && t <= min + range)).toBe(true);
				expect(new Set(ticks).size).toBe(ticks.length);
			})
		);
	});

	it('does not repeat a value when nothing was counted', () => {
		expect(axisTicks(0, 1, true)).toEqual([0, 1]);
	});
});

describe('labelIndices', () => {
	it('keeps both ends, never repeats and never exceeds the room', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 400 }),
				fc.integer({ min: 0, max: 40 }),
				(count, fits) => {
					const at = labelIndices(count, fits);
					expect(at[0]).toBe(0);
					expect(at.at(-1)).toBe(count - 1);
					expect(new Set(at).size).toBe(at.length);
					expect(at.length).toBeLessThanOrEqual(Math.max(2, fits));
				}
			)
		);
	});
});

describe('axisLabels', () => {
	it('never prints two count ticks the same way', () => {
		fc.assert(
			fc.property(fc.nat(5_000_000), fc.integer({ min: 1, max: 100000 }), (min, range) => {
				const labels = axisLabels(axisTicks(min, range, true));
				expect(new Set(labels).size).toBe(labels.length);
			})
		);
	});

	it('stays short when short is already distinct', () => {
		expect(axisLabels([0, 1500, 3000])).toEqual(['0', '1.5K', '3.0K']);
	});
});
