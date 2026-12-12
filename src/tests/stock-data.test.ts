import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import {
	MAX_STALE_SECONDS,
	StockError,
	binancePair,
	forexPair,
	frankfurterStart,
	freshSeconds,
	loadSeries,
	parseBinance,
	parseFrankfurter,
	remember,
	type Store,
} from '../lib/server/stock-data.js';
import { footerText, PERIODS, type Series } from '../lib/server/stock-chart-core.js';

vi.mock('../lib/server/safe-fetch.js', () => ({ safeFetch: vi.fn() }));

const ser = (source: string, c = 100): Series => ({
	source,
	symbol: 'X',
	name: '',
	currency: 'USD',
	exchange: '',
	gmtOffset: 0,
	points: [
		{ t: 1, o: c, h: c, l: c, c, v: 0 },
		{ t: 2, o: c, h: c, l: c, c, v: 0 },
	],
});

function store(): Store & { map: Map<string, string> } {
	const map = new Map<string, string>();
	return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => void map.set(k, v) };
}
let clock = 1_000_000_000_000;
const now = () => clock;

const boom = () => Promise.reject(new Error('network down'));

describe('loadSeries', () => {
	it('uses Yahoo, saves a copy, and serves it fresh without calling again', async () => {
		const st = store();
		const yahoo = vi.fn(async () => ser('Yahoo Finance'));
		const deps = { store: st, yahoo, binance: boom, frankfurter: boom, now };
		expect((await loadSeries('AAPL', '1mo', deps)).source).toBe('Yahoo Finance');
		expect((await loadSeries('AAPL', '1mo', deps)).source).toBe('Yahoo Finance');
		expect(yahoo).toHaveBeenCalledTimes(1);
		clock += (freshSeconds('1mo') + 1) * 1000;
		await loadSeries('AAPL', '1mo', deps);
		expect(yahoo).toHaveBeenCalledTimes(2);
	});
	it('falls back to Binance for a coin and Frankfurter for a currency pair', async () => {
		const deps = (over: any) => ({
			store: store(),
			yahoo: boom,
			binance: boom,
			frankfurter: boom,
			now,
			...over,
		});
		const coin = await loadSeries(
			'BTC-USD',
			'1mo',
			deps({ binance: async () => ser('Binance') })
		);
		expect(coin.source).toBe('Binance');
		const fx = await loadSeries(
			'EURUSD=X',
			'1mo',
			deps({ frankfurter: async () => ser('ECB rates (Frankfurter)') })
		);
		expect(fx.source).toBe('ECB rates (Frankfurter)');
	});
	it('does not try a coin or currency source for a stock', async () => {
		const binance = vi.fn(boom);
		const frankfurter = vi.fn(boom);
		await expect(
			loadSeries('AAPL', '1mo', { store: store(), yahoo: boom, binance, frankfurter, now })
		).rejects.toBeInstanceOf(StockError);
		expect(binance).not.toHaveBeenCalled();
		expect(frankfurter).not.toHaveBeenCalled();
	});
	it('serves an older copy, marked stale, when every source fails', async () => {
		clock += 10_000_000;
		const st = store();
		const good = {
			store: st,
			yahoo: async () => ser('Yahoo Finance', 5),
			binance: boom,
			frankfurter: boom,
			now,
		};
		await loadSeries('MSFT', '1d', good);
		clock += 3 * 3600 * 1000;
		const out = await loadSeries('MSFT', '1d', { ...good, yahoo: boom });
		expect(out.points[0].c).toBe(5);
		expect(out.staleSeconds).toBe(3 * 3600);
		expect(footerText([out])).toContain('Saved copy, 3 hours old');
	});
	it('gives up on a copy older than a day', async () => {
		const st = store();
		const good = {
			store: st,
			yahoo: async () => ser('Yahoo Finance'),
			binance: boom,
			frankfurter: boom,
			now,
		};
		await loadSeries('NVDA', '1d', good);
		clock += (MAX_STALE_SECONDS + 60) * 1000;
		await expect(loadSeries('NVDA', '1d', { ...good, yahoo: boom })).rejects.toThrow(
			/price service/
		);
	});
	it('shares one fetch between identical requests in flight', async () => {
		let release!: (s: Series) => void;
		const yahoo = vi.fn(() => new Promise<Series>((r) => (release = r)));
		const deps = { store: store(), yahoo, binance: boom, frankfurter: boom, now };
		const a = loadSeries('TSLA', '5d', deps);
		const b = loadSeries('TSLA', '5d', deps);
		await new Promise((r) => setTimeout(r, 0));
		release(ser('Yahoo Finance'));
		await Promise.all([a, b]);
		expect(yahoo).toHaveBeenCalledTimes(1);
	});
	it('keeps a StockError message from the source', async () => {
		await expect(
			loadSeries('ZZZZ', '1mo', {
				store: store(),
				yahoo: () => Promise.reject(new StockError('No prices for ZZZZ.')),
				binance: boom,
				frankfurter: boom,
				now,
			})
		).rejects.toThrow('No prices for ZZZZ.');
	});
	it('survives a cache that throws', async () => {
		const bad: Store = {
			get: () => Promise.reject(new Error('x')),
			put: () => Promise.reject(new Error('x')),
		};
		const out = await loadSeries('KO', '1mo', {
			store: { get: async () => null, put: bad.put },
			yahoo: async () => ser('Yahoo Finance'),
			binance: boom,
			frankfurter: boom,
			now,
		});
		expect(out.source).toBe('Yahoo Finance');
	});
	it('fresh time grows with the period and is never zero', () => {
		const order = ['1d', '5d', '1mo', 'ytd', 'max'] as const;
		for (let i = 1; i < order.length; i++)
			expect(freshSeconds(order[i])).toBeGreaterThanOrEqual(freshSeconds(order[i - 1]));
		for (const p of Object.keys(PERIODS)) expect(freshSeconds(p as any)).toBeGreaterThan(0);
	});
});

describe('remember', () => {
	it('computes once, then reads the saved answer (null included)', async () => {
		const st = store();
		const make = vi.fn(async () => 'AAPL');
		expect(await remember('k', 60, make, st)).toBe('AAPL');
		expect(await remember('k', 60, make, st)).toBe('AAPL');
		expect(make).toHaveBeenCalledTimes(1);
		const none = vi.fn(async () => null);
		await remember('n', 60, none, st);
		await remember('n', 60, none, st);
		expect(none).toHaveBeenCalledTimes(1);
	});
	it('does not save a failure', async () => {
		const st = store();
		await expect(remember('f', 60, () => Promise.reject(new Error('no')), st)).rejects.toThrow(
			'no'
		);
		expect(st.map.size).toBe(0);
	});
});

describe('Binance', () => {
	it('maps coin symbols to pairs', () => {
		expect(binancePair('BTC-USD')).toEqual({ pair: 'BTCUSDT', base: 'BTC', quote: 'USD' });
		expect(binancePair('eth-eur')).toEqual({ pair: 'ETHEUR', base: 'ETH', quote: 'EUR' });
		for (const s of ['AAPL', 'BTC', 'BTC-JPY', '']) expect(binancePair(s)).toBeNull();
	});
	it('parses candles and ignores junk rows', () => {
		const rows = [
			[1_000_000, '1', '3', '0.5', '2', '10'],
			'junk',
			[2_000_000, '2', '4', '1', '3', '20'],
			[3, 'x', 1, 1, 1, 1],
		];
		const s = parseBinance(rows, { base: 'BTC', quote: 'USD' }, '1mo')!;
		expect(s.points.map((p) => p.c)).toEqual([2, 3]);
		expect(s.source).toBe('Binance');
		expect(parseBinance([[1, 1, 1, 1, 1, 1]], { base: 'A', quote: 'USD' }, '1mo')).toBeNull();
		expect(parseBinance({ code: -1121 }, { base: 'A', quote: 'USD' }, '1mo')).toBeNull();
	});
	it('year to date drops last year', () => {
		const t = Date.UTC(2026, 5, 1);
		const rows = [Date.UTC(2025, 11, 30), Date.UTC(2026, 0, 2), Date.UTC(2026, 0, 3)].map(
			(ms) => [ms, '1', '1', '1', '1', '1']
		);
		expect(parseBinance(rows, { base: 'A', quote: 'USD' }, 'ytd', t)!.points).toHaveLength(2);
	});
});

describe('Frankfurter', () => {
	it('reads currency pairs and rejects non-currencies', () => {
		expect(forexPair('EURUSD=X')).toEqual({ from: 'EUR', to: 'USD' });
		for (const s of ['AAPL', 'XXXYYY=X', 'EURUSD']) expect(forexPair(s)).toBeNull();
	});
	it('parses a rates object in date order', () => {
		const j = {
			rates: { '2026-11-03': { USD: 1.2 }, '2026-11-02': { USD: 1.1 }, '2026-11-04': {} },
		};
		const s = parseFrankfurter(j, { from: 'EUR', to: 'USD' })!;
		expect(s.points.map((p) => p.c)).toEqual([1.1, 1.2]);
		expect(s.symbol).toBe('EURUSD=X');
		expect(parseFrankfurter({}, { from: 'EUR', to: 'USD' })).toBeNull();
	});
	it('start dates are valid and in order of period length', () => {
		const t = Date.UTC(2026, 10, 29);
		const starts = (['1d', '5d', '1mo', '3mo', '6mo', '1y', '5y', 'max'] as const).map((p) =>
			frankfurterStart(p, t)
		);
		for (const s of starts) expect(s).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect([...starts].sort().reverse()).toEqual(starts);
		expect(frankfurterStart('ytd', t)).toBe('2026-01-01');
	});
	it('never throws on any input', () => {
		fc.assert(
			fc.property(fc.anything(), (j) => void parseFrankfurter(j, { from: 'EUR', to: 'USD' }))
		);
		fc.assert(
			fc.property(
				fc.anything(),
				(j) => void parseBinance(j, { base: 'A', quote: 'USD' }, '1mo')
			)
		);
	});
});

describe('footer', () => {
	it('names every source once and the age only when a copy is old', () => {
		expect(footerText([ser('Yahoo Finance'), ser('Yahoo Finance')])).toBe(
			'Made with svjeez.texoport.in  ·  Yahoo Finance data, may be delayed. Not financial advice.'
		);
		expect(footerText([ser('Yahoo Finance'), ser('Binance')])).toContain(
			'Yahoo Finance + Binance data'
		);
		expect(footerText([{ ...ser('Binance'), staleSeconds: 600 }])).toContain(
			'Saved copy, 10 minutes old'
		);
		expect(footerText([{ ...ser('Binance'), staleSeconds: 30 }])).not.toContain('Saved copy');
	});
});
