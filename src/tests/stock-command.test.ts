import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import {
	PERIODS,
	STYLES,
	bucket,
	buildStockSvg,
	niceTicks,
	parseYahooChart,
	formatPrice,
	type Series,
} from '../lib/server/stock-chart-core.js';
import {
	applyKey,
	buildComponents,
	decodeState,
	encodeState,
	capSymbols,
	type StockState,
} from '../lib/server/stock-state.js';
import {
	handleStockComponent,
	handleStockCommand,
	pickQuote,
	splitCompare,
} from '../lib/server/stock-command.js';
import {
	convertSeries,
	forexSymbol,
	isCurrencyCode,
	majorOf,
} from '../lib/server/stock-currency.js';
import { alignSeries, buildCompareSvg } from '../lib/server/stock-compare-core.js';

const yahoo = (close: (number | null)[], extra: any = {}) => ({
	chart: {
		result: [
			{
				meta: {
					symbol: 'AAPL',
					longName: 'Apple Inc.',
					currency: 'USD',
					gmtoffset: -18000,
				},
				timestamp: close.map((_, i) => 1_700_000_000 + i * 86400),
				indicators: {
					quote: [
						{
							close,
							open: close,
							high: close,
							low: close,
							volume: close.map(() => 1000),
							...extra,
						},
					],
				},
			},
		],
	},
});

const series = (n: number): Series => ({
	symbol: 'AAPL',
	name: 'Apple <Inc> & Co',
	currency: 'USD',
	exchange: 'NasdaqGS',
	gmtOffset: 0,
	points: Array.from({ length: n }, (_, i) => ({
		t: 1e9 + i * 60,
		o: 100 + i,
		h: 103 + i,
		l: 98 + i,
		c: 101 + i,
		v: 5000 + i,
	})),
});

const state: StockState = {
	symbols: ['AAPL'],
	currency: '',
	period: '1mo',
	style: 'area',
	theme: 'dark',
	volume: false,
	user: '123',
};

describe('parseYahooChart', () => {
	it('drops null holes and keeps the rest', () => {
		const s = parseYahooChart(yahoo([10, null, 12, 13]));
		expect(s?.points.map((p) => p.c)).toEqual([10, 12, 13]);
		expect(s?.name).toBe('Apple Inc.');
	});
	it('returns null for junk and for fewer than two points', () => {
		expect(parseYahooChart(null)).toBeNull();
		expect(parseYahooChart({ chart: { error: { code: 'Not Found' } } })).toBeNull();
		expect(parseYahooChart(yahoo([10]))).toBeNull();
	});
	it('never throws and never yields NaN, whatever it is given', () => {
		fc.assert(
			fc.property(fc.anything(), (j) => {
				const s = parseYahooChart(j);
				if (s)
					for (const p of s.points)
						for (const v of [p.o, p.h, p.l, p.c, p.v])
							expect(Number.isFinite(v)).toBe(true);
			})
		);
	});
});

describe('chart maths', () => {
	it('bucket keeps the first open, last close and the extremes, and respects the cap', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 600 }),
				fc.integer({ min: 2, max: 100 }),
				(n, max) => {
					const pts = series(n).points;
					const b = bucket(pts, max);
					expect(b.length).toBeLessThanOrEqual(Math.max(max, 1));
					expect(b[0].o).toBe(pts[0].o);
					expect(b[b.length - 1].c).toBe(pts[n - 1].c);
					expect(Math.max(...b.map((p) => p.h))).toBe(Math.max(...pts.map((p) => p.h)));
					expect(Math.min(...b.map((p) => p.l))).toBe(Math.min(...pts.map((p) => p.l)));
				}
			)
		);
	});
	it('niceTicks stays inside the range, ascending, and is short', () => {
		fc.assert(
			fc.property(
				fc.double({ min: -1e6, max: 1e6, noNaN: true }),
				fc.double({ min: 0, max: 1e6, noNaN: true }),
				(a, d) => {
					const t = niceTicks(a, a + d, 5);
					expect(t.length).toBeLessThanOrEqual(20);
					for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThan(t[i - 1]);
				}
			)
		);
	});
	it('formats prices', () => {
		expect(formatPrice(1234.5)).toBe('1,235');
		expect(formatPrice(12.3)).toBe('12.30');
		expect(formatPrice(NaN)).toBe('-');
	});
});

describe('buildStockSvg', () => {
	it('draws every period, style and theme as a valid, bounded SVG with no script', () => {
		for (const period of Object.keys(PERIODS) as (keyof typeof PERIODS)[])
			for (const style of STYLES)
				for (const theme of ['dark', 'light'] as const)
					for (const volume of [true, false]) {
						const svg = buildStockSvg(series(300), { period, style, theme, volume });
						expect(svg.startsWith('<svg')).toBe(true);
						expect(svg).not.toMatch(/NaN|Infinity|<script/);
					}
	});
	it('escapes text from the data', () => {
		const svg = buildStockSvg(series(10), {
			period: '1mo',
			style: 'line',
			theme: 'dark',
			volume: false,
		});
		expect(svg).not.toContain('<Inc>');
		expect(svg).toContain('&lt;Inc&gt;');
	});
	it('copes with a flat price and a single-valued volume', () => {
		const s = series(5);
		s.points = s.points.map((p) => ({ ...p, o: 50, h: 50, l: 50, c: 50, v: 0 }));
		expect(
			buildStockSvg(s, { period: '1d', style: 'candles', theme: 'light', volume: true })
		).not.toMatch(/NaN/);
	});
	it('refuses fewer than two points', () => {
		expect(() =>
			buildStockSvg(series(1), { period: '1mo', style: 'area', theme: 'dark', volume: false })
		).toThrow();
	});
});

describe('buttons', () => {
	it('round-trips state through a custom_id of at most 100 characters, worst case included', () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^[A-Za-z0-9.^=-]{1,20}$/), {
					minLength: 1,
					maxLength: 6,
				}),
				fc.constantFrom(...(Object.keys(PERIODS) as any[])),
				fc.constantFrom(...STYLES),
				fc.boolean(),
				fc.constantFrom('', 'EUR', 'JPY'),
				(syms, period, style, volume, currency) => {
					const symbols = capSymbols(syms);
					fc.pre(symbols.length > 0);
					const s = {
						...state,
						symbols,
						currency,
						period,
						style,
						volume,
						user: '9'.repeat(20),
					};
					for (const key of ['p:max', 'refresh', 'style', 'theme']) {
						const id = encodeState(s, key);
						expect(id.length).toBeLessThanOrEqual(100);
						expect(decodeState(id)?.state).toEqual(s);
					}
				}
			)
		);
	});
	it('keeps the first symbol and drops what does not fit', () => {
		const out = capSymbols(['AAPL', 'AAPL', 'MSFT', 'A'.repeat(20), 'B'.repeat(20), 'GOOG']);
		expect(out[0]).toBe('AAPL');
		expect(out.join('+').length).toBeLessThanOrEqual(36);
		expect(new Set(out).size).toBe(out.length);
		expect(out.length).toBeLessThanOrEqual(4);
	});
	it('rejects forged ids', () => {
		for (const id of [
			'',
			'stk|',
			'stk|A|x|area|dark|1|-|1|k',
			'stk|A|1mo|area|dark|2|-|1|k',
			'stk|A|1mo|area|dark|1|euro|1|k',
			'stk|A|1mo|area|dark|1|-|x|k',
			'stk|A+A|1mo|area|dark|1|-|1|k',
			'x|A|1mo|area|dark|1|-|1|k',
			'stk|A|B|1mo|area|dark|1|-|1|k',
		])
			expect(decodeState(id)).toBeNull();
		expect(decodeState(42)).toBeNull();
	});
	it('applies each key', () => {
		expect(applyKey(state, 'p:5y').period).toBe('5y');
		expect(applyKey(state, 'p:bogus').period).toBe('1mo');
		expect(applyKey(state, 'style').style).toBe('line');
		expect(applyKey({ ...state, style: 'candles' }, 'style').style).toBe('area');
		expect(applyKey(state, 'vol').volume).toBe(true);
		expect(applyKey(state, 'theme').theme).toBe('light');
		expect(applyKey(state, 'refresh')).toEqual(state);
	});
	it('builds at most five buttons a row, unique ids, selected period highlighted', () => {
		const rows = buildComponents(state);
		const all = rows.flatMap((r) => r.components);
		for (const r of rows) expect(r.components.length).toBeLessThanOrEqual(5);
		expect(new Set(all.map((b) => b.custom_id)).size).toBe(all.length);
		expect(all.find((b) => b.label === '1M')?.style).toBe(1);
	});
	it('lets only the person who ran the command click', () => {
		const after = vi.fn();
		const id = encodeState(state, 'p:5y');
		const click = (uid: string) =>
			handleStockComponent(
				{
					data: { custom_id: id },
					member: { user: { id: uid } },
					token: 't',
					application_id: 'a',
				},
				{ botToken: 'b', origin: 'http://x' },
				after
			);
		expect(click('999')).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(after).not.toHaveBeenCalled();
		expect(click('123')).toEqual({ type: 6 });
		expect(after).toHaveBeenCalledTimes(1);
		after.mock.calls[0][0].catch?.(() => {});
	});
	it('answers /chart with a deferred reply', () => {
		const after = vi.fn();
		const r = handleStockCommand(
			{
				data: { options: [{ name: 'symbol', value: 'AAPL' }] },
				member: { user: { id: '1' } },
				token: 't',
				application_id: 'a',
			},
			{ botToken: 'b', origin: 'http://x' },
			after
		);
		expect(r).toEqual({ type: 5, data: {} });
		after.mock.calls[0][0].catch?.(() => {});
	});
});

describe('comparison buttons', () => {
	it('drop style and volume on a comparison, keep them on one symbol', () => {
		const labels = (st: StockState) =>
			buildComponents(st).flatMap((r) => r.components.map((b) => b.label));
		expect(labels(state).some((l) => l.startsWith('Style'))).toBe(true);
		expect(
			labels({ ...state, symbols: ['AAPL', 'MSFT'] }).some(
				(l) => l.startsWith('Style') || l.startsWith('Volume')
			)
		).toBe(false);
	});
});

describe('names, coins and currencies', () => {
	const q = (symbol: string, quoteType: string) => ({ symbol, quoteType });
	it('prefers an exact symbol, then a coin against USD, then the first result', () => {
		expect(pickQuote([q('AAPL34.SA', 'EQUITY'), q('AAPL', 'EQUITY')], 'aapl')).toBe('AAPL');
		expect(pickQuote([q('BTCB', 'ETF'), q('BTC-USD', 'CRYPTOCURRENCY')], 'btc')).toBe(
			'BTC-USD'
		);
		expect(pickQuote([q('AAPL', 'EQUITY'), q('X', 'EQUITY')], 'apple')).toBe('AAPL');
		expect(pickQuote([q('JUNK', 'OPTION')], 'x')).toBeNull();
		expect(pickQuote([], 'x')).toBeNull();
	});
	it('reads currency pairs in the usual spellings', () => {
		for (const t of ['EUR/USD', 'eurusd', 'EUR USD', 'eur-usd'])
			expect(forexSymbol(t)).toBe('EURUSD=X');
		for (const t of ['AAPL', 'EUR', 'USD/USD', 'ABC/DEF', 'BTC-USD', ''])
			expect(forexSymbol(t)).toBeNull();
	});
	it('knows real currency codes', () => {
		for (const c of ['USD', 'eur', 'JPY', 'BRL', 'INR']) expect(isCurrencyCode(c)).toBe(true);
		for (const c of ['', 'US', 'DOLLAR', 'XXXX', 'BTC', 5, null])
			expect(isCurrencyCode(c)).toBe(false);
	});
	it('maps pence to pounds', () => {
		expect(majorOf('GBp')).toEqual({ code: 'GBP', factor: 0.01 });
		expect(majorOf('usd')).toEqual({ code: 'USD', factor: 1 });
	});
	it('converts with the latest rate at or before each point', () => {
		const px = (t: number, c: number) => ({ t, o: c, h: c, l: c, c, v: 0 });
		const base: Series = {
			...series(1),
			currency: 'USD',
			points: [px(10, 100), px(20, 100), px(30, 100)],
		};
		const rate: Series = { ...base, points: [px(5, 2), px(25, 3)] };
		const out = convertSeries(base, rate, 'EUR');
		expect(out.points.map((p) => p.c)).toEqual([200, 200, 300]);
		expect(out.currency).toBe('EUR');
		expect(convertSeries(base, null, 'GBP', 0.01).points[0].c).toBe(1);
	});
	it('splits compare lists and caps them at three', () => {
		expect(splitCompare('MSFT, GOOG vs bitcoin and EUR/USD')).toEqual([
			'MSFT',
			'GOOG',
			'bitcoin',
		]);
		expect(splitCompare('')).toEqual([]);
		expect(splitCompare(undefined)).toEqual([]);
	});
});

describe('credit', () => {
	it('every chart says it was made with svjeez.texoport.in', () => {
		const opts = { period: '1mo', style: 'area', theme: 'dark', volume: false } as const;
		expect(buildStockSvg(series(10), opts)).toContain('svjeez.texoport.in');
		expect(buildCompareSvg([series(10), series(10)], opts)).toContain('svjeez.texoport.in');
	});
});

describe('comparison charts', () => {
	const mk = (symbol: string, from: number, to: number, base: number): Series => ({
		...series(1),
		symbol,
		points: Array.from({ length: to - from + 1 }, (_, i) => ({
			t: from + i,
			o: base,
			h: base,
			l: base,
			c: base + i,
			v: 1,
		})),
	});
	it('measures every series from its own start of a shared window', () => {
		const a = mk('A', 0, 100, 100);
		const b = mk('B', 50, 150, 10);
		const { times, pct } = alignSeries([a, b]);
		expect(times[0]).toBe(50);
		expect(times[times.length - 1]).toBe(100);
		expect(pct[0][0]).toBeCloseTo(0);
		expect(pct[1][0]).toBeCloseTo(0);
		expect(pct[0].every((v) => v !== null)).toBe(true);
	});
	it('falls back to the whole span when series barely overlap', () => {
		const { times, pct } = alignSeries([mk('A', 0, 100, 50), mk('B', 99, 300, 50)]);
		expect(times[0]).toBe(0);
		expect(pct[1][0]).toBeNull();
	});
	it('never gives NaN, whatever the series', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 50 }),
				fc.integer({ min: 1, max: 80 }),
				fc.integer({ min: 2, max: 4 }),
				(from, len, n) => {
					const list = Array.from({ length: n }, (_, i) =>
						mk(`S${i}`, from + i * 3, from + i * 3 + len, 5 + i)
					);
					const svg = buildCompareSvg(list, {
						period: '1mo',
						style: 'line',
						theme: 'dark',
						volume: false,
					});
					expect(svg).not.toMatch(/NaN|Infinity/);
				}
			)
		);
	});
	it('needs two series', () => {
		expect(() =>
			buildCompareSvg([series(5)], {
				period: '1mo',
				style: 'line',
				theme: 'dark',
				volume: false,
			})
		).toThrow();
	});
	it('shows each symbol in the legend, escaped', () => {
		const a = { ...mk('A<B', 0, 20, 10) };
		const svg = buildCompareSvg([a, mk('MSFT', 0, 20, 10)], {
			period: '3mo',
			style: 'line',
			theme: 'light',
			volume: false,
			branding: { accent: '#7c5cff', serverName: 'S' },
		});
		expect(svg).toContain('A&lt;B');
		expect(svg).toContain('MSFT');
	});
});
