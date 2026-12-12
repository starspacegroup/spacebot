/**
 * Turn raw benchmark rows into a chart series for one host figure.
 *
 * A 30-day range holds tens of thousands of one-minute rows; drawing them all
 * makes an unreadable smear. Rows are grouped into a bounded number of equal
 * time buckets and each bucket is averaged. Rows with no value for the figure
 * (older rows, or a host that could not read it) are skipped, never read as 0.
 */

export interface SeriesPoint {
	date: string;
	value: number;
	label: string;
}

export const MAX_POINTS = 96;

const RANGE_MINUTES: Record<string, number> = {
	'1h': 60,
	'6h': 360,
	'24h': 1440,
	'7d': 10080,
	'30d': 43200,
};

/** SQLite's `YYYY-MM-DD HH:MM:SS` is UTC without a marker. */
export function parseRecordedAt(value: string): number {
	return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function labelFor(ms: number, range: string): string {
	const date = new Date(ms);
	return range === '7d' || range === '30d'
		? date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric' })
		: date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function bucketSeries(
	rows: Array<Record<string, any>>,
	key: string,
	range = '24h',
	maxPoints = MAX_POINTS
): SeriesPoint[] {
	const samples: Array<{ at: number; value: number }> = [];
	for (const row of rows ?? []) {
		const value = row?.[key];
		const at = row?.recorded_at ? parseRecordedAt(row.recorded_at) : NaN;
		if (typeof value === 'number' && Number.isFinite(value) && Number.isFinite(at)) {
			samples.push({ at, value });
		}
	}
	if (samples.length === 0) return [];

	const span = (RANGE_MINUTES[range] ?? 1440) * 60_000;
	const width = Math.max(span / Math.max(1, maxPoints), 1);
	const buckets = new Map<number, { sum: number; count: number }>();
	for (const { at, value } of samples) {
		const index = Math.floor(at / width);
		const bucket = buckets.get(index) ?? { sum: 0, count: 0 };
		bucket.sum += value;
		bucket.count += 1;
		buckets.set(index, bucket);
	}

	return [...buckets.entries()]
		.sort(([a], [b]) => a - b)
		.map(([index, { sum, count }]) => {
			const at = index * width + width / 2;
			return {
				date: new Date(at).toISOString(),
				value: Math.round((sum / count) * 10) / 10,
				label: labelFor(at, range),
			};
		});
}
