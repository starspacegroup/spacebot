/**
 * /stock: the pure part. No network, no Discord, no clock.
 *
 * Turns Yahoo Finance chart JSON into points, and points into an SVG scene built with svjeez.
 * The command (stock-command.ts) fetches, calls these, turns the SVG into a PNG and posts it.
 * Everything here is a plain function of its input, so the property tests can throw junk at it.
 */

import { el, def, render, Picture, picture } from 'svjeez';
import { derivePalette, type Branding } from './stock-branding.js';

export const PERIODS = {
	'1d': { range: '1d', interval: '5m', label: '1 day' },
	'5d': { range: '5d', interval: '15m', label: '5 days' },
	'1mo': { range: '1mo', interval: '1d', label: '1 month' },
	'3mo': { range: '3mo', interval: '1d', label: '3 months' },
	'6mo': { range: '6mo', interval: '1d', label: '6 months' },
	ytd: { range: 'ytd', interval: '1d', label: 'Year to date' },
	'1y': { range: '1y', interval: '1d', label: '1 year' },
	'5y': { range: '5y', interval: '1wk', label: '5 years' },
	max: { range: 'max', interval: '1mo', label: 'All time' },
} as const;
export type PeriodKey = keyof typeof PERIODS;
export const DEFAULT_PERIOD: PeriodKey = '1mo';

export const STYLES = ['area', 'line', 'candles'] as const;
export type ChartStyle = (typeof STYLES)[number];
export const THEMES = ['dark', 'light'] as const;
export type ChartTheme = (typeof THEMES)[number];

export function periodOrDefault(v: unknown): PeriodKey {
	return typeof v === 'string' && Object.hasOwn(PERIODS, v) ? (v as PeriodKey) : DEFAULT_PERIOD;
}
export function styleOrDefault(v: unknown): ChartStyle {
	return (STYLES as readonly string[]).includes(v as string) ? (v as ChartStyle) : 'area';
}
export function themeOrDefault(v: unknown): ChartTheme {
	return v === 'light' ? 'light' : 'dark';
}

export interface Point {
	t: number; // unix seconds
	o: number;
	h: number;
	l: number;
	c: number;
	v: number;
}

export interface Series {
	/** Where the prices came from, for the footer. */
	source?: string;
	/** Set when this is a saved copy: how many seconds old it is. */
	staleSeconds?: number;
	symbol: string;
	name: string;
	currency: string;
	exchange: string;
	gmtOffset: number; // seconds
	points: Point[];
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** The most points a chart draws. A longer series is merged into buckets first. */
export const MAX_LINE_POINTS = 240;
export const MAX_CANDLES = 80;

/**
 * Read Yahoo's `v8/finance/chart` answer. Returns null when it holds no usable prices.
 * Yahoo leaves `null` holes (halts, missing minutes); a point with no close is dropped, and a
 * missing open, high or low falls back to the close so a candle is never NaN.
 */
export function parseYahooChart(json: any): Series | null {
	const r = json?.chart?.result?.[0];
	if (!r || !Array.isArray(r.timestamp)) return null;
	const q = r.indicators?.quote?.[0];
	if (!q || !Array.isArray(q.close)) return null;
	const points: Point[] = [];
	for (let i = 0; i < r.timestamp.length; i++) {
		const t = r.timestamp[i];
		const c = q.close[i];
		if (!finite(t) || !finite(c)) continue;
		const o = finite(q.open?.[i]) ? q.open[i] : c;
		const h = finite(q.high?.[i]) ? q.high[i] : Math.max(o, c);
		const l = finite(q.low?.[i]) ? q.low[i] : Math.min(o, c);
		const v = finite(q.volume?.[i]) && q.volume[i] > 0 ? q.volume[i] : 0;
		points.push({ t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v });
	}
	if (points.length < 2) return null;
	const meta = r.meta ?? {};
	const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
	return {
		source: 'Yahoo Finance',
		symbol: text(meta.symbol, 20),
		name: text(meta.longName || meta.shortName, 60),
		currency: text(meta.currency, 8),
		exchange: text(meta.fullExchangeName || meta.exchangeName, 30),
		gmtOffset: finite(meta.gmtoffset) ? meta.gmtoffset : 0,
		points,
	};
}

/** Merge a series into at most `max` buckets: first open, highest high, lowest low, last close. */
export function bucket(points: Point[], max: number): Point[] {
	if (points.length <= max) return points;
	const out: Point[] = [];
	const size = points.length / max;
	for (let b = 0; b < max; b++) {
		const from = Math.floor(b * size);
		const to = b === max - 1 ? points.length : Math.max(from + 1, Math.floor((b + 1) * size));
		const slice = points.slice(from, to);
		out.push({
			t: slice[slice.length - 1].t,
			o: slice[0].o,
			h: Math.max(...slice.map((p) => p.h)),
			l: Math.min(...slice.map((p) => p.l)),
			c: slice[slice.length - 1].c,
			v: slice.reduce((s, p) => s + p.v, 0),
		});
	}
	return out;
}

/** Round axis values: about `count` of them, each a multiple of 1, 2, 2.5 or 5 times a power of ten. */
export function niceTicks(min: number, max: number, count = 5): number[] {
	if (!finite(min) || !finite(max) || count < 2) return [];
	if (max < min) [min, max] = [max, min];
	if (max === min) {
		const pad = Math.abs(min) * 0.01 || 1;
		min -= pad;
		max += pad;
	}
	const raw = (max - min) / (count - 1);
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
	const first = Math.ceil(min / step) * step;
	const ticks: number[] = [];
	for (let v = first, n = 0; v <= max + step * 1e-9 && n < 20; v += step, n++) {
		const t = Number(v.toPrecision(12));
		if (ticks.length === 0 || t > ticks[ticks.length - 1]) ticks.push(t);
	}
	return ticks;
}

export function formatPrice(n: number): string {
	if (!finite(n)) return '-';
	const abs = Math.abs(n);
	const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
	return n.toLocaleString('en-US', {
		minimumFractionDigits: abs >= 1000 ? 0 : abs >= 1 ? 2 : 0,
		maximumFractionDigits: digits,
	});
}

export function formatVolume(n: number): string {
	if (!finite(n)) return '-';
	for (const [size, suffix] of [
		[1e12, 'T'],
		[1e9, 'B'],
		[1e6, 'M'],
		[1e3, 'K'],
	] as const) {
		if (n >= size) return `${(n / size).toFixed(n / size >= 100 ? 0 : 1)}${suffix}`;
	}
	return String(Math.round(n));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** A time-axis label in the exchange's own clock (`gmtOffset` seconds ahead of UTC). */
export function formatAxisTime(t: number, gmtOffset: number, period: PeriodKey): string {
	const d = new Date((t + gmtOffset) * 1000);
	const pad = (n: number) => String(n).padStart(2, '0');
	if (period === '1d') return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
	if (period === '5d') return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()}`;
	if (period === '5y' || period === 'max') return String(d.getUTCFullYear());
	if (period === '1y' || period === 'ytd')
		return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
	return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export interface SceneOptions {
	period: PeriodKey;
	style: ChartStyle;
	theme: ChartTheme;
	volume: boolean;
	/** Colors and badge from the server's branding. Absent means the plain palette. */
	branding?: Branding | null;
}

/** Shown on every chart: the library credit, the data source and the disclaimer. */
export const CREDIT = 'Made with svjeez.texoport.in';
/** The footer line for the series on a chart: credit, where the prices came from, the disclaimer. */
export function footerText(list: Series[]): string {
	const sources = [...new Set(list.map((x) => x.source ?? 'Yahoo Finance'))].join(' + ');
	const age = Math.max(0, ...list.map((x) => x.staleSeconds ?? 0));
	const old =
		age >= 120
			? ` Saved copy, ${age >= 7200 ? `${Math.round(age / 3600)} hours` : `${Math.round(age / 60)} minutes`} old.`
			: '';
	return `${CREDIT}  ·  ${sources} data, may be delayed.${old} Not financial advice.`;
}

export const WIDTH = 1000;
export const HEIGHT = 560;

const num = (n: number) => String(Math.round(n * 100) / 100);

/** Build the chart as an SVG string. Throws only on a series with fewer than two points. */
export function buildStockSvg(series: Series, opts: SceneOptions): string {
	const pal = derivePalette(opts.theme, opts.branding);
	const all = series.points;
	if (all.length < 2) throw new Error('A chart needs at least two points');

	const first = all[0];
	const last = all[all.length - 1];
	const change = last.c - first.c;
	const pct = first.c !== 0 ? (change / first.c) * 100 : 0;
	const tone = change >= 0 ? pal.up : pal.down;

	const candles = opts.style === 'candles';
	const pts = bucket(all, candles ? MAX_CANDLES : MAX_LINE_POINTS);

	// Plot area.
	const left = 30;
	const right = WIDTH - 90;
	const top = 118;
	const showVolume = opts.volume && pts.some((p) => p.v > 0);
	const bottom = HEIGHT - 64;
	const volH = showVolume ? 70 : 0;
	const priceBottom = bottom - (showVolume ? volH + 14 : 0);

	let lo = Math.min(...pts.map((p) => (candles ? p.l : p.c)));
	let hi = Math.max(...pts.map((p) => (candles ? p.h : p.c)));
	if (hi === lo) {
		hi += Math.abs(hi) * 0.01 || 1;
		lo -= Math.abs(lo) * 0.01 || 1;
	}
	const padY = (hi - lo) * 0.06;
	lo -= padY;
	hi += padY;
	const y = (v: number) => priceBottom - ((v - lo) / (hi - lo)) * (priceBottom - top);
	const step = (right - left) / pts.length;
	const x = (i: number) => left + step * (i + 0.5);

	const ticks = niceTicks(lo, hi, 5).filter((v) => v >= lo && v <= hi);
	const nodes: any[] = [el.rect({ width: WIDTH, height: HEIGHT, fill: pal.bg })];
	if (pal.accent) nodes.push(el.rect({ width: WIDTH, height: 6, fill: pal.accent }));

	// Header: symbol, name, last price, change.
	nodes.push(
		el.text(
			{
				x: left,
				y: 52,
				fill: pal.accent ?? pal.text,
				fontSize: 34,
				fontWeight: 700,
				fontFamily: 'Inter, sans-serif',
			},
			series.symbol || '?'
		),
		el.text(
			{ x: left, y: 82, fill: pal.muted, fontSize: 18, fontFamily: 'Inter, sans-serif' },
			[series.name, series.exchange].filter(Boolean).join('  ·  ').slice(0, 70)
		),
		el.text(
			{
				x: WIDTH - 30,
				y: 52,
				fill: pal.text,
				fontSize: 34,
				fontWeight: 700,
				textAnchor: 'end',
				fontFamily: 'Inter, sans-serif',
			},
			`${formatPrice(last.c)} ${series.currency}`.trim()
		),
		el.text(
			{
				x: WIDTH - 30,
				y: 82,
				fill: tone,
				fontSize: 20,
				fontWeight: 600,
				textAnchor: 'end',
				fontFamily: 'Inter, sans-serif',
			},
			`${change >= 0 ? '+' : '-'}${formatPrice(Math.abs(change))}  (${change >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(2)}%)`
		)
	);

	// Grid and price axis.
	for (const v of ticks) {
		nodes.push(
			el.line({ x1: left, x2: right, y1: y(v), y2: y(v), stroke: pal.grid, strokeWidth: 1 }),
			el.text(
				{
					x: right + 10,
					y: y(v) + 5,
					fill: pal.muted,
					fontSize: 15,
					fontFamily: 'Inter, sans-serif',
				},
				formatPrice(v)
			)
		);
	}

	// Time axis: five labels, spread evenly.
	const labelCount = Math.min(5, pts.length);
	for (let k = 0; k < labelCount; k++) {
		const i = labelCount === 1 ? 0 : Math.round((k * (pts.length - 1)) / (labelCount - 1));
		nodes.push(
			el.text(
				{
					x: Math.min(Math.max(x(i), left + 20), right - 20),
					y: HEIGHT - 34,
					fill: pal.muted,
					fontSize: 15,
					textAnchor: 'middle',
					fontFamily: 'Inter, sans-serif',
				},
				formatAxisTime(pts[i].t, series.gmtOffset, opts.period)
			)
		);
	}

	// Volume bars.
	if (showVolume) {
		const vmax = Math.max(...pts.map((p) => p.v));
		const bw = Math.max(1, step * 0.7);
		pts.forEach((p, i) => {
			if (p.v <= 0) return;
			const h = Math.max(1, (p.v / vmax) * volH);
			nodes.push(
				el.rect({
					x: x(i) - bw / 2,
					y: bottom - h,
					width: bw,
					height: h,
					fill: p.c >= p.o ? pal.up : pal.down,
					fillOpacity: 0.45,
				})
			);
		});
		nodes.push(
			el.text(
				{
					x: left,
					y: bottom - volH - 2,
					fill: pal.muted,
					fontSize: 13,
					fontFamily: 'Inter, sans-serif',
				},
				`Volume, peak ${formatVolume(vmax)}`
			)
		);
	}

	// The price itself.
	if (candles) {
		const bw = Math.max(1.5, step * 0.62);
		pts.forEach((p, i) => {
			const col = p.c >= p.o ? pal.up : pal.down;
			const top2 = y(Math.max(p.o, p.c));
			const bot2 = y(Math.min(p.o, p.c));
			nodes.push(
				el.line({
					x1: x(i),
					x2: x(i),
					y1: y(p.h),
					y2: y(p.l),
					stroke: col,
					strokeWidth: 1.5,
				}),
				el.rect({
					x: x(i) - bw / 2,
					y: top2,
					width: bw,
					height: Math.max(1, bot2 - top2),
					fill: col,
				})
			);
		});
	} else {
		const line = pts
			.map((p, i) => `${i === 0 ? 'M' : 'L'}${num(x(i))} ${num(y(p.c))}`)
			.join('');
		if (opts.style === 'area') {
			const fade = def.linearGradient({ x1: 0, y1: 0, x2: 0, y2: 1 }, [
				el.stop({ offset: 0, stopColor: tone, stopOpacity: 0.35 }),
				el.stop({ offset: 1, stopColor: tone, stopOpacity: 0 }),
			]);
			nodes.push(
				el.path({
					d: `${line}L${num(x(pts.length - 1))} ${num(priceBottom)}L${num(x(0))} ${num(priceBottom)}Z`,
					fill: fade,
				})
			);
		}
		nodes.push(
			el.path({
				d: line,
				fill: 'none',
				stroke: tone,
				strokeWidth: 2.5,
				strokeLinejoin: 'round',
				strokeLinecap: 'round',
			}),
			el.circle({ cx: x(pts.length - 1), cy: y(last.c), r: 4.5, fill: tone })
		);
	}

	const brand = opts.branding;
	if (brand?.serverName || brand?.iconBytes) {
		let bx = left;
		if (brand.iconBytes) {
			try {
				const icon = picture(brand.iconBytes);
				nodes.push(
					Picture({ src: icon, x: bx, y: HEIGHT - 24, width: 18, height: 18, radius: 9 })
				);
				bx += 26;
			} catch {
				// An icon svjeez cannot read is left out; the name still shows.
			}
		}
		if (brand.serverName) {
			nodes.push(
				el.text(
					{
						x: bx,
						y: HEIGHT - 10,
						fill: pal.accent ?? pal.muted,
						fontSize: 13,
						fontWeight: 600,
						fontFamily: 'Inter, sans-serif',
					},
					brand.serverName.slice(0, 40)
				)
			);
		}
	}

	nodes.push(
		el.text(
			{
				x: WIDTH - 30,
				y: HEIGHT - 10,
				fill: pal.muted,
				fontSize: 12,
				textAnchor: 'end',
				fontFamily: 'Inter, sans-serif',
				opacity: 0.8,
			},
			footerText([series])
		)
	);

	return render(
		{
			width: WIDTH,
			height: HEIGHT,
			duration: 1,
			title: `${series.symbol} price chart, ${PERIODS[opts.period].label}`,
			desc: `${series.name || series.symbol}: ${formatPrice(first.c)} to ${formatPrice(last.c)} ${series.currency}`,
		},
		nodes
	);
}
