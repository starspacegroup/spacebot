import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { axisLabels, axisTicks, dateLabels } from './axis.js';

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

describe('dateLabels', () => {
	it('never overlaps two labels and always shows the last date', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 10, max: 140 }), { minLength: 2, maxLength: 400 }),
				fc.integer({ min: 60, max: 2000 }),
				(widths, inner) => {
					const xs = widths.map((_, i) => 44 + (i * inner) / (widths.length - 1));
					const placed = dateLabels(xs, widths);
					expect(placed.at(-1)?.index).toBe(widths.length - 1);
					const boxes = placed.map(({ index, anchor }) => {
						const from =
							xs[index] -
							widths[index] * (anchor === 'start' ? 0 : anchor === 'end' ? 1 : 0.5);
						return [from, from + widths[index]];
					});
					for (let i = 1; i < boxes.length; i++) {
						expect(boxes[i][0] - boxes[i - 1][1]).toBeGreaterThanOrEqual(8 - 1e-6);
					}
				}
			)
		);
	});

	it('shows both ends when there is room', () => {
		expect(dateLabels([0, 300], [40, 40]).map((l) => l.index)).toEqual([0, 1]);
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

	it('never prints two ticks the same way for one-decimal readings', () => {
		const tenths = fc.nat(100_000).map((n) => n / 10);
		fc.assert(
			fc.property(fc.array(tenths, { minLength: 1, maxLength: 40 }), (values) => {
				const min = Math.min(...values);
				const range = Math.max(...values, 1) - min || 1;
				const whole = values.every(Number.isInteger);
				const labels = axisLabels(axisTicks(min, range, whole));
				expect(new Set(labels).size).toBe(labels.length);
			})
		);
	});

	it('stays short when short is already distinct', () => {
		expect(axisLabels([0, 1500, 3000])).toEqual(['0', '1.5K', '3.0K']);
	});
});
