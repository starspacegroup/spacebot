/**
 * /chart with `compare`: several symbols on one chart as percent change from a common start.
 * Pure, like stock-chart-core.ts.
 */

import { el, render } from 'svjeez';
import {
	footerText,
	HEIGHT,
	PERIODS,
	WIDTH,
	formatAxisTime,
	niceTicks,
	type SceneOptions,
	type Series,
} from './stock-chart-core.js';
import { derivePalette, ensureContrast, type Hex } from './stock-branding.js';

export const MAX_COMPARE = 4;
const BUCKETS = 240;

/** Okabe-Ito colors: told apart by people with common color blindness too. */
const LINES: Hex[] = ['#56b4e9', '#e69f00', '#cc79a7', '#009e73'];

export interface Aligned {
	times: number[];
	/** One array per series, percent change from that series' value at the window start. */
	pct: Array<Array<number | null>>;
}

/**
 * Put the series on one time grid. The window is where every series has data (so intraday stock and
 * crypto are measured over the same hours); if they barely overlap it falls back to the whole span.
 */
export function alignSeries(list: Series[], buckets = BUCKETS): Aligned {
	const firsts = list.map((s) => s.points[0].t);
	const lasts = list.map((s) => s.points[s.points.length - 1].t);
	const minFirst = Math.min(...firsts);
	const maxLast = Math.max(...lasts);
	let start = Math.max(...firsts);
	let end = Math.min(...lasts);
	if (end - start < 0.2 * (maxLast - minFirst)) {
		start = minFirst;
		end = maxLast;
	}
	if (end <= start) end = start + 1;
	const times = Array.from(
		{ length: buckets },
		(_, k) => start + ((end - start) * k) / (buckets - 1)
	);
	const pct = list.map((s) => {
		const out: Array<number | null> = [];
		let j = 0;
		let base: number | null = null;
		for (const t of times) {
			while (j + 1 < s.points.length && s.points[j + 1].t <= t) j++;
			const p = s.points[j];
			if (p.t > t) {
				out.push(null);
				continue;
			}
			if (base === null) base = p.c;
			out.push(base ? (p.c / base - 1) * 100 : null);
		}
		return out;
	});
	return { times, pct };
}

const sign = (n: number) => (n >= 0 ? '+' : '-');
const fmtPct = (n: number) => `${sign(n)}${Math.abs(n).toFixed(Math.abs(n) >= 100 ? 0 : 2)}%`;

export function buildCompareSvg(list: Series[], opts: SceneOptions): string {
	if (list.length < 2) throw new Error('A comparison needs at least two series');
	const pal = derivePalette(opts.theme, opts.branding);
	const colors = list.map((_, i) =>
		ensureContrast(i === 0 && pal.accent ? pal.accent : LINES[i % LINES.length], pal.bg, 3)
	);
	const { times, pct } = alignSeries(list);

	const left = 30;
	const right = WIDTH - 90;
	const top = 118;
	const bottom = HEIGHT - 64;
	const all = pct.flat().filter((v): v is number => v !== null);
	let lo = Math.min(0, ...all);
	let hi = Math.max(0, ...all);
	if (hi === lo) hi = lo + 1;
	const pad = (hi - lo) * 0.08;
	lo -= pad;
	hi += pad;
	const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
	const x = (k: number) => left + ((right - left) * k) / (times.length - 1);
	const font = 'Inter, sans-serif';

	const nodes: any[] = [el.rect({ width: WIDTH, height: HEIGHT, fill: pal.bg })];
	if (pal.accent) nodes.push(el.rect({ width: WIDTH, height: 6, fill: pal.accent }));

	nodes.push(
		el.text(
			{ x: left, y: 50, fill: pal.text, fontSize: 28, fontWeight: 700, fontFamily: font },
			`Compare, ${PERIODS[opts.period].label}`
		),
		el.text(
			{ x: left, y: 76, fill: pal.muted, fontSize: 15, fontFamily: font },
			`Percent change${list[0].currency ? `, prices in ${list[0].currency}` : ''}`
		)
	);

	// Legend: one entry per series with its final change, laid out in a row.
	const slot = (WIDTH - 2 * left) / list.length;
	list.forEach((s, i) => {
		const lastV = [...pct[i]].reverse().find((v) => v !== null) ?? 0;
		const lx = left + slot * i;
		nodes.push(
			el.rect({ x: lx, y: 90, width: 14, height: 14, rx: 3, fill: colors[i] }),
			el.text(
				{
					x: lx + 22,
					y: 103,
					fill: pal.text,
					fontSize: 15,
					fontWeight: 600,
					fontFamily: font,
				},
				s.symbol.slice(0, 14)
			),
			el.text(
				{
					x: lx + 22 + 9 * Math.min(14, s.symbol.length) + 8,
					y: 103,
					fill: lastV >= 0 ? pal.up : pal.down,
					fontSize: 15,
					fontFamily: font,
				},
				fmtPct(lastV)
			)
		);
	});

	for (const v of niceTicks(lo, hi, 5).filter((t) => t >= lo && t <= hi)) {
		nodes.push(
			el.line({
				x1: left,
				x2: right,
				y1: y(v),
				y2: y(v),
				stroke: v === 0 ? pal.muted : pal.grid,
				strokeWidth: v === 0 ? 1.5 : 1,
			}),
			el.text(
				{ x: right + 10, y: y(v) + 5, fill: pal.muted, fontSize: 15, fontFamily: font },
				`${v > 0 ? '+' : ''}${v}%`
			)
		);
	}
	for (let k = 0; k < 5; k++) {
		const i = Math.round((k * (times.length - 1)) / 4);
		nodes.push(
			el.text(
				{
					x: Math.min(Math.max(x(i), left + 20), right - 20),
					y: HEIGHT - 34,
					fill: pal.muted,
					fontSize: 15,
					textAnchor: 'middle',
					fontFamily: font,
				},
				formatAxisTime(times[i], list[0].gmtOffset, opts.period)
			)
		);
	}

	list.forEach((_, i) => {
		let d = '';
		pct[i].forEach((v, k) => {
			if (v === null) return;
			d += `${d ? 'L' : 'M'}${Math.round(x(k) * 100) / 100} ${Math.round(y(v) * 100) / 100}`;
		});
		if (d)
			nodes.push(
				el.path({
					d,
					fill: 'none',
					stroke: colors[i],
					strokeWidth: 2.5,
					strokeLinejoin: 'round',
					strokeLinecap: 'round',
				})
			);
	});

	const brand = opts.branding;
	if (brand?.serverName) {
		nodes.push(
			el.text(
				{
					x: left,
					y: HEIGHT - 10,
					fill: pal.accent ?? pal.muted,
					fontSize: 13,
					fontWeight: 600,
					fontFamily: font,
				},
				brand.serverName.slice(0, 40)
			)
		);
	}
	nodes.push(
		el.text(
			{
				x: WIDTH - 30,
				y: HEIGHT - 10,
				fill: pal.muted,
				fontSize: 12,
				textAnchor: 'end',
				fontFamily: font,
				opacity: 0.8,
			},
			footerText(list)
		)
	);

	return render(
		{
			width: WIDTH,
			height: HEIGHT,
			duration: 1,
			title: `Comparison of ${list.map((s) => s.symbol).join(', ')}, ${PERIODS[opts.period].label}`,
		},
		nodes
	);
}
