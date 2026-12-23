import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	cpuPercent,
	parseMemAvailable,
	sampleHostStats,
	sumCpuTimes,
	usedPercent,
} from '../lib/server/host-stats.js';
import { MAX_POINTS, bucketSeries } from '../lib/status/host-series.js';

describe('host stats arithmetic', () => {
	it('computes CPU busy percent between two samples', () => {
		expect(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(50);
		expect(cpuPercent(null, { idle: 1, total: 2 })).toBeNull();
		expect(cpuPercent({ idle: 5, total: 10 }, { idle: 5, total: 10 })).toBeNull();
	});

	it('sums every core', () => {
		const core = { times: { user: 1, nice: 0, sys: 1, idle: 2, irq: 0 } };
		expect(sumCpuTimes([core, core])).toEqual({ idle: 4, total: 8 });
	});

	it('reads MemAvailable, which counts reclaimable cache as free', () => {
		expect(parseMemAvailable('MemTotal: 10 kB\nMemAvailable:    2048 kB\n')).toBe(2048 * 1024);
		expect(parseMemAvailable('nothing here')).toBeNull();
	});

	it('property: a percentage is always between 0 and 100, or null', () => {
		fc.assert(
			fc.property(
				fc.double({ noNaN: true }),
				fc.double({ noNaN: true }),
				(available, total) => {
					const v = usedPercent(available, total);
					expect(v === null || (v >= 0 && v <= 100)).toBe(true);
				}
			)
		);
		fc.assert(
			fc.property(
				fc.record({ idle: fc.nat(), total: fc.nat() }),
				fc.record({ idle: fc.nat(), total: fc.nat() }),
				(a, b) => {
					const v = cpuPercent(a, b);
					expect(v === null || (v >= 0 && v <= 100)).toBe(true);
				}
			)
		);
	});

	it('samples this machine without throwing', async () => {
		const stats = await sampleHostStats();
		expect(stats.host_mem_percent).toBeGreaterThanOrEqual(0);
		expect(stats.host_disk_percent).toBeLessThanOrEqual(100);
		expect(stats.process_rss_mb).toBeGreaterThan(0);
	});
});

describe('bucketSeries', () => {
	const row = (minute: number, value: number | null) => ({
		recorded_at: new Date(Date.UTC(2026, 0, 1, 0, minute))
			.toISOString()
			.slice(0, 19)
			.replace('T', ' '),
		host_cpu_percent: value,
	});

	it('skips rows with no value instead of charting them as zero', () => {
		const series = bucketSeries(
			[row(0, null), row(1, 40), row(2, null)],
			'host_cpu_percent',
			'1h'
		);
		expect(series.map((p) => p.value)).toEqual([40]);
	});

	it('averages rows that share a bucket', () => {
		const series = bucketSeries([row(0, 10), row(0, 30)], 'host_cpu_percent', '1h');
		expect(series).toHaveLength(1);
		expect(series[0].value).toBe(20);
	});

	it('property: never more points than the cap, in time order, values inside the input range', () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.tuple(fc.integer({ min: 0, max: 43000 }), fc.integer({ min: 0, max: 100 })),
					{
						maxLength: 400,
					}
				),
				(pairs) => {
					const series = bucketSeries(
						pairs.map(([m, v]) => row(m, v)),
						'host_cpu_percent',
						'30d'
					);
					expect(series.length).toBeLessThanOrEqual(MAX_POINTS + 1);
					const dates = series.map((p) => p.date);
					expect([...dates].sort()).toEqual(dates);
					for (const p of series) {
						expect(p.value).toBeGreaterThanOrEqual(0);
						expect(p.value).toBeLessThanOrEqual(100);
					}
				}
			)
		);
	});

	it('is empty for no data', () => {
		expect(bucketSeries([], 'host_cpu_percent')).toEqual([]);
	});
});
