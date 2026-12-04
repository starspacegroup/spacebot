/**
 * Where /chart gets prices, and how it copes when a source is down.
 *
 *   1. A fresh saved copy, if there is one (cache, below).
 *   2. Yahoo Finance: stocks, funds, indices, coins, currencies, intraday. Unofficial, so it can
 *      throttle or change without notice.
 *   3. If Yahoo fails: Binance's public candles for a coin (`BTC-USD`), or Frankfurter's ECB
 *      rates for a currency pair (`EURUSD=X`, daily only).
 *   4. If those fail or do not apply: an older saved copy, up to a day old, marked as such.
 *
 * Saved copies live in Cloudflare's Cache API (per data center, free, no database writes) and, where
 * that does not exist (the Node gateway, tests), in memory. Identical requests in flight at once
 * share one fetch.
 */

import { safeFetch } from './safe-fetch.js';
import { log } from '../log.js';
import {
	PERIODS,
	parseYahooChart,
	type PeriodKey,
	type Point,
	type Series,
} from './stock-chart-core.js';
import { isCurrencyCode } from './stock-currency.js';

export class StockError extends Error {}

const YAHOO = 'https://query1.finance.yahoo.com';
export const YAHOO_HEADERS = {
	'User-Agent': 'Mozilla/5.0 (compatible; SpaceBot)',
	Accept: 'application/json',
};
const BINANCE = 'https://data-api.binance.vision';
const FRANKFURTER = 'https://api.frankfurter.dev/v1';

/** An older saved copy is still better than an error, up to this long. */
export const MAX_STALE_SECONDS = 24 * 3600;

// ---- cache -------------------------------------------------------------------------------------

export interface Store {
	get(key: string): Promise<string | null>;
	put(key: string, value: string, ttlSeconds: number): Promise<void>;
}

const memory = new Map<string, { value: string; expires: number }>();
const MEMORY_MAX = 200;

export const memoryStore: Store = {
	async get(key) {
		const hit = memory.get(key);
		if (!hit || hit.expires < Date.now()) {
			memory.delete(key);
			return null;
		}
		return hit.value;
	},
	async put(key, value, ttl) {
		if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string);
		memory.set(key, { value, expires: Date.now() + ttl * 1000 });
	},
};

const cacheUrl = (key: string) => `https://cache.spacebot.invalid/chart/${encodeURIComponent(key)}`;

/** Cloudflare's per-colo Cache API when the runtime has it, memory otherwise. */
export function defaultStore(): Store {
	const c = (globalThis as any).caches?.default;
	if (!c) return memoryStore;
	return {
		async get(key) {
			try {
				const r: Response | undefined = await c.match(cacheUrl(key));
				return r ? await r.text() : null;
			} catch {
				return null;
			}
		},
		async put(key, value, ttl) {
			try {
				await c.put(
					cacheUrl(key),
					new Response(value, { headers: { 'Cache-Control': `public, max-age=${ttl}` } })
				);
			} catch {
				// A cache that will not take a copy is not worth failing a chart over.
			}
		},
	};
}

/** How long a saved series counts as fresh, by how far back it reaches. */
export function freshSeconds(period: PeriodKey): number {
	switch (period) {
		case '1d':
			return 60;
		case '5d':
			return 300;
		case '1mo':
		case '3mo':
		case '6mo':
			return 900;
		case 'ytd':
		case '1y':
			return 3600;
		default:
			return 6 * 3600;
	}
}

// ---- sources -----------------------------------------------------------------------------------

async function json(url: string, maxBytes = 2 * 1024 * 1024): Promise<any> {
	const res = await safeFetch(url, { headers: YAHOO_HEADERS }, { maxBytes, timeoutMs: 8000 });
	if (!res.ok) throw new StockError(`HTTP ${res.status}`);
	return res.json();
}

export async function fetchYahoo(symbol: string, period: PeriodKey): Promise<Series> {
	const { range, interval } = PERIODS[period];
	const res = await safeFetch(
		`${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`,
		{ headers: YAHOO_HEADERS },
		{ maxBytes: 2 * 1024 * 1024, timeoutMs: 8000 }
	);
	if (res.status === 404) throw new StockError(`No prices for ${symbol}.`);
	if (!res.ok) throw new StockError("I couldn't reach the price service. Try again soon.");
	const series = parseYahooChart(await res.json());
	if (!series) throw new StockError(`${symbol} has no prices for ${PERIODS[period].label}.`);
	if (!series.symbol) series.symbol = symbol;
	return series;
}

/** `BTC-USD` to a Binance pair. Binance lists most coins against USDT, not USD. */
export function binancePair(symbol: string): { pair: string; base: string; quote: string } | null {
	const m = /^([A-Z0-9]{2,10})-(USD|USDT|EUR|GBP)$/.exec(symbol.toUpperCase());
	if (!m) return null;
	return {
		pair: `${m[1]}${m[2] === 'USD' ? 'USDT' : m[2]}`,
		base: m[1],
		quote: m[2] === 'USDT' ? 'USD' : m[2],
	};
}

const BINANCE_PERIOD: Record<PeriodKey, { interval: string; limit: number }> = {
	'1d': { interval: '5m', limit: 288 },
	'5d': { interval: '15m', limit: 480 },
	'1mo': { interval: '1d', limit: 30 },
	'3mo': { interval: '1d', limit: 90 },
	'6mo': { interval: '1d', limit: 180 },
	ytd: { interval: '1d', limit: 366 },
	'1y': { interval: '1d', limit: 365 },
	'5y': { interval: '1w', limit: 261 },
	max: { interval: '1w', limit: 1000 },
};

/** Binance candles to a series. Pure, so it is tested without the network. */
export function parseBinance(
	rows: unknown,
	pair: { base: string; quote: string },
	period: PeriodKey,
	now = Date.now()
): Series | null {
	if (!Array.isArray(rows)) return null;
	const ytdStart = period === 'ytd' ? Date.UTC(new Date(now).getUTCFullYear(), 0, 1) / 1000 : 0;
	const points: Point[] = [];
	for (const r of rows) {
		if (!Array.isArray(r)) continue;
		const [t, o, h, l, c, v] = [Number(r[0]) / 1000, +r[1], +r[2], +r[3], +r[4], +r[5]];
		if (![t, o, h, l, c].every(Number.isFinite) || t < ytdStart) continue;
		points.push({ t, o, h, l, c, v: Number.isFinite(v) && v > 0 ? v : 0 });
	}
	if (points.length < 2) return null;
	return {
		source: 'Binance',
		symbol: `${pair.base}-${pair.quote}`,
		name: `${pair.base} / ${pair.quote}`,
		currency: pair.quote,
		exchange: 'Binance',
		gmtOffset: 0,
		points,
	};
}

export async function fetchBinance(symbol: string, period: PeriodKey): Promise<Series> {
	const pair = binancePair(symbol);
	if (!pair) throw new StockError('not a Binance coin');
	const { interval, limit } = BINANCE_PERIOD[period];
	const rows = await json(
		`${BINANCE}/api/v3/klines?symbol=${pair.pair}&interval=${interval}&limit=${limit}`
	);
	const series = parseBinance(rows, pair, period);
	if (!series) throw new StockError(`${symbol} has no prices for ${PERIODS[period].label}.`);
	return series;
}

/** `EURUSD=X` to its two currencies, when both are real codes. */
export function forexPair(symbol: string): { from: string; to: string } | null {
	const m = /^([A-Z]{3})([A-Z]{3})=X$/.exec(symbol.toUpperCase());
	return m && isCurrencyCode(m[1]) && isCurrencyCode(m[2]) ? { from: m[1], to: m[2] } : null;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Where Frankfurter's range starts for a period. A one-day chart gets the last week (daily only). */
export function frankfurterStart(period: PeriodKey, now = Date.now()): string {
	const day = 86400_000;
	switch (period) {
		case '1d':
			return iso(now - 7 * day);
		case '5d':
			return iso(now - 10 * day);
		case '1mo':
			return iso(now - 31 * day);
		case '3mo':
			return iso(now - 92 * day);
		case '6mo':
			return iso(now - 183 * day);
		case 'ytd':
			return `${new Date(now).getUTCFullYear()}-01-01`;
		case '1y':
			return iso(now - 366 * day);
		case '5y':
			return iso(now - 5 * 366 * day);
		default:
			return '1999-01-04';
	}
}

export function parseFrankfurter(j: any, pair: { from: string; to: string }): Series | null {
	const rates = j?.rates;
	if (!rates || typeof rates !== 'object') return null;
	const points: Point[] = [];
	for (const [date, v] of Object.entries<any>(rates)) {
		const c = Number(v?.[pair.to]);
		const t = Date.parse(`${date}T00:00:00Z`) / 1000;
		if (Number.isFinite(c) && Number.isFinite(t)) points.push({ t, o: c, h: c, l: c, c, v: 0 });
	}
	points.sort((a, b) => a.t - b.t);
	if (points.length < 2) return null;
	return {
		source: 'ECB rates (Frankfurter)',
		symbol: `${pair.from}${pair.to}=X`,
		name: `${pair.from} / ${pair.to}`,
		currency: pair.to,
		exchange: 'Daily rates',
		gmtOffset: 0,
		points,
	};
}

export async function fetchFrankfurter(symbol: string, period: PeriodKey): Promise<Series> {
	const pair = forexPair(symbol);
	if (!pair) throw new StockError('not a currency pair');
	const j = await json(
		`${FRANKFURTER}/${frankfurterStart(period)}..?base=${pair.from}&symbols=${pair.to}`
	);
	const series = parseFrankfurter(j, pair);
	if (!series) throw new StockError(`${symbol} has no rates for ${PERIODS[period].label}.`);
	return series;
}

// ---- the chain ---------------------------------------------------------------------------------

export interface Deps {
	store: Store;
	yahoo: (symbol: string, period: PeriodKey) => Promise<Series>;
	binance: (symbol: string, period: PeriodKey) => Promise<Series>;
	frankfurter: (symbol: string, period: PeriodKey) => Promise<Series>;
	now: () => number;
}

const defaults = (): Deps => ({
	store: defaultStore(),
	yahoo: fetchYahoo,
	binance: fetchBinance,
	frankfurter: fetchFrankfurter,
	now: Date.now,
});

interface Saved {
	at: number;
	series: Series;
}

const inflight = new Map<string, Promise<Series>>();

/** The fallback for a symbol, if its kind has one. */
function fallbackFor(
	symbol: string,
	d: Deps
): ((s: string, p: PeriodKey) => Promise<Series>) | null {
	if (binancePair(symbol)) return d.binance;
	if (forexPair(symbol)) return d.frankfurter;
	return null;
}

async function readSaved(store: Store, key: string): Promise<Saved | null> {
	try {
		const raw = await store.get(key);
		if (!raw) return null;
		const s = JSON.parse(raw) as Saved;
		return s && Array.isArray(s.series?.points) && Number.isFinite(s.at) ? s : null;
	} catch {
		return null;
	}
}

/** Prices for one symbol and period, from the best source that answers. */
export function loadSeries(
	symbol: string,
	period: PeriodKey,
	deps?: Partial<Deps>
): Promise<Series> {
	const d = { ...defaults(), ...deps };
	const key = `series/${symbol.toUpperCase()}/${period}`;
	const running = inflight.get(key);
	if (running) return running;
	const work = (async () => {
		const saved = await readSaved(d.store, key);
		const age = saved ? (d.now() - saved.at) / 1000 : Infinity;
		if (saved && age < freshSeconds(period)) return saved.series;

		const keep = (series: Series) =>
			d.store
				.put(
					key,
					JSON.stringify({ at: d.now(), series } satisfies Saved),
					MAX_STALE_SECONDS
				)
				.catch(() => {});

		let failure: unknown;
		try {
			const series = await d.yahoo(symbol, period);
			await keep(series);
			return series;
		} catch (err) {
			failure = err;
		}
		const fb = fallbackFor(symbol, d);
		if (fb) {
			try {
				log.warn(
					`[Chart] Yahoo failed for ${symbol} (${String(failure)}); trying a fallback.`
				);
				const series = await fb(symbol, period);
				await keep(series);
				return series;
			} catch (err) {
				failure = err;
			}
		}
		if (saved && age <= MAX_STALE_SECONDS) {
			return { ...saved.series, staleSeconds: Math.round(age) };
		}
		throw failure instanceof StockError
			? failure
			: new StockError("I couldn't reach the price service. Try again soon.");
	})().finally(() => inflight.delete(key));
	inflight.set(key, work);
	return work;
}

/** A small saved-answer helper for lookups (name to symbol): a day by default. */
export async function remember<T>(
	key: string,
	ttlSeconds: number,
	make: () => Promise<T>,
	store: Store = defaultStore()
): Promise<T> {
	const raw = await store.get(key).catch(() => null);
	if (raw) {
		try {
			return JSON.parse(raw) as T;
		} catch {
			// a bad copy is just a miss
		}
	}
	const value = await make();
	await store.put(key, JSON.stringify(value), ttlSeconds).catch(() => {});
	return value;
}
