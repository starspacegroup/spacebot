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
