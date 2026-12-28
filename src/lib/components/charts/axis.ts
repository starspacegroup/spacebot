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

/** Which of `count` points get a date label: evenly spread, first and last included. */
export function labelIndices(count: number, fits: number): number[] {
	const shown = Math.min(count, Math.max(2, fits));
	if (shown < 2) return count === 1 ? [0] : [];
	return Array.from({ length: shown }, (_, i) => Math.round((i * (count - 1)) / (shown - 1)));
}

/**
 * Short labels for axis values ("1.2K"). Decimals are added until no two
 * different values read the same.
 */
export function axisLabels(values: number[]): string[] {
	const short = (value: number, decimals: number) => {
		if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(decimals)}M`;
		if (value >= 1000) return `${(value / 1000).toFixed(decimals)}K`;
		return Math.round(value).toString();
	};
	for (let decimals = 1; decimals <= 6; decimals++) {
		const labels = values.map((v) => short(v, decimals));
		if (new Set(labels).size === new Set(values.map(Math.round)).size) return labels;
	}
	return values.map((v) => Math.round(v).toLocaleString('en-US'));
}

/** Pixels a 12px label needs, rounded up so that nothing is cut off. */
export const labelWidth = (text: string) => text.length * 7.5;
