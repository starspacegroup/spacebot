/**
 * Currencies for /chart: which codes are real, forex pair symbols, pence-style minor units, and
 * converting a price series into another currency with a rate series. Pure: the command fetches.
 */

import type { Point, Series } from './stock-chart-core.js';

const FALLBACK = [
	'USD',
	'EUR',
	'GBP',
	'JPY',
	'CHF',
	'CAD',
	'AUD',
	'NZD',
	'CNY',
	'HKD',
	'SGD',
	'SEK',
	'NOK',
	'DKK',
	'PLN',
	'CZK',
	'HUF',
	'TRY',
	'ZAR',
	'MXN',
	'BRL',
	'ARS',
	'CLP',
	'COP',
	'INR',
	'IDR',
	'KRW',
	'THB',
	'MYR',
	'PHP',
	'TWD',
	'VND',
	'AED',
	'SAR',
	'ILS',
	'EGP',
	'NGN',
	'KES',
	'RUB',
	'UAH',
	'RON',
	'ISK',
];

let codes: Set<string> | null = null;
function codeSet(): Set<string> {
	if (codes) return codes;
	try {
		const list = (Intl as any).supportedValuesOf?.('currency') as string[] | undefined;
		codes = new Set(list?.length ? list : FALLBACK);
	} catch {
		codes = new Set(FALLBACK);
	}
	return codes;
}

/** True for an ISO 4217 code such as `EUR` (any case). */
export function isCurrencyCode(v: unknown): boolean {
	return typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) && codeSet().has(v.toUpperCase());
}

/** `EUR/USD`, `eur usd` or `EURUSD` to Yahoo's `EURUSD=X`; null when it is not a currency pair. */
export function forexSymbol(q: string): string | null {
	const m = /^([A-Za-z]{3})\s*[/\s-]?\s*([A-Za-z]{3})$/.exec(q.trim());
	if (!m) return null;
	const [a, b] = [m[1].toUpperCase(), m[2].toUpperCase()];
	return a !== b && isCurrencyCode(a) && isCurrencyCode(b) ? `${a}${b}=X` : null;
}

/** Yahoo quotes some prices in a minor unit (pence). Name the major currency and the factor. */
const MINOR: Record<string, [string, number]> = {
	GBp: ['GBP', 0.01],
	GBX: ['GBP', 0.01],
	ZAc: ['ZAR', 0.01],
	ZAC: ['ZAR', 0.01],
	ILA: ['ILS', 0.01],
};
export function majorOf(code: string): { code: string; factor: number } {
	const m = MINOR[code];
	return m ? { code: m[0], factor: m[1] } : { code: code.toUpperCase(), factor: 1 };
}

export function rateSymbol(from: string, to: string): string {
	return `${from}${to}=X`;
}

/**
 * Convert prices into `to`. `rate` is the price of one `from` in `to` over the same period (or
 * null when no conversion is needed apart from the minor-unit factor). Each point uses the latest
 * rate at or before its time, or the first rate if it comes earlier.
 */
export function convertSeries(series: Series, rate: Series | null, to: string, factor = 1): Series {
	const r = rate?.points ?? [];
	let j = 0;
	const points: Point[] = series.points.map((p) => {
		while (j + 1 < r.length && r[j + 1].t <= p.t) j++;
		const k = (r.length ? r[j].c : 1) * factor;
		return { t: p.t, o: p.o * k, h: p.h * k, l: p.l * k, c: p.c * k, v: p.v };
	});
	return { ...series, currency: to, points };
}
