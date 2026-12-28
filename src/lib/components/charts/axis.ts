/**
 * Horizontal grid values for a chart whose baseline is `min`. Counts get whole
 * steps, so a small range never prints the same rounded number twice.
 */
export function axisTicks(min: number, range: number, wholeNumbers: boolean): number[] {
	if (!wholeNumbers) return [0, 0.25, 0.5, 0.75, 1].map((t) => min + range * t);
	const step = Math.max(1, Math.ceil(range / 4));
	const ticks: number[] = [];
	for (let value = min; value <= min + range; value += step) ticks.push(value);
	return ticks;
}

export type DateLabel = { index: number; anchor: 'start' | 'middle' | 'end' };

/**
 * Which points get a date label. `xs` are the points' pixel positions and
 * `widths` their label widths. The last date always shows. The first shows
 * when it clears the last, and others fill in, evenly spread, only where their
 * box stays clear of every box already placed.
 */
export function dateLabels(xs: number[], widths: number[], gap = 8): DateLabel[] {
	const last = xs.length - 1;
	if (last < 0) return [];
	if (last === 0) return [{ index: 0, anchor: 'middle' }];
	const box = ({ index, anchor }: DateLabel) => {
		const shift = anchor === 'start' ? 0 : anchor === 'end' ? 1 : 0.5;
		const from = xs[index] - widths[index] * shift;
		return [from, from + widths[index]];
	};
	const placed: DateLabel[] = [{ index: last, anchor: 'end' }];
	const place = (label: DateLabel) => {
		const [from, to] = box(label);
		const clear = placed.every((other) => {
			const [a, b] = box(other);
			return to + gap <= a || b + gap <= from;
		});
		if (clear) placed.push(label);
	};
	place({ index: 0, anchor: 'start' });
	const slot = Math.max(70, Math.max(...widths) + gap);
	const fits = Math.min(xs.length, Math.floor((xs[last] - xs[0]) / slot) + 1);
	for (let i = 1; i < fits - 1; i++) {
		place({ index: Math.round((i * last) / (fits - 1)), anchor: 'middle' });
	}
	return placed.sort((a, b) => a.index - b.index);
}

/**
 * Short labels for axis values ("1.2K"). Decimals are added until no two
 * different values read the same.
 */
export function axisLabels(values: number[]): string[] {
	const whole = values.every(Number.isInteger);
	const short = (value: number, decimals: number) => {
		if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(decimals)}M`;
		if (value >= 1000) return `${(value / 1000).toFixed(decimals)}K`;
		return value.toFixed(whole ? 0 : decimals);
	};
	const wanted = new Set(values).size;
	for (let decimals = 1; decimals <= 6; decimals++) {
		const labels = values.map((v) => short(v, decimals));
		if (new Set(labels).size === wanted) return labels;
	}
	return values.map((v) => v.toLocaleString('en-US', { maximumFractionDigits: 6 }));
}

/** Pixels a 12px label needs, rounded up so that nothing is cut off. */
export const labelWidth = (text: string) => text.length * 7.5;
