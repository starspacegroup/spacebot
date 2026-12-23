/**
 * /chart buttons. The chart's settings live in each button's custom_id, so the message needs no
 * stored state: a click decodes the id, applies the change it stands for, and redraws.
 *
 *   stk|<symbols, joined by +>|<period>|<style>|<theme>|<volume 0/1>|<currency or ->|<user id>|<key>
 *
 * `key` only makes ids unique (Discord rejects two buttons with one id), so the selected
 * period's button and Refresh can both carry the current settings.
 */

import {
	PERIODS,
	STYLES,
	periodOrDefault,
	styleOrDefault,
	themeOrDefault,
	type ChartStyle,
	type ChartTheme,
	type PeriodKey,
} from './stock-chart-core.js';

export interface StockState {
	/** One symbol, or the primary followed by those it is compared with. */
	symbols: string[];
	/** Convert prices into this ISO currency; empty keeps each symbol's own. */
	currency: string;
	period: PeriodKey;
	style: ChartStyle;
	theme: ChartTheme;
	volume: boolean;
	user: string;
}

export const STOCK_PREFIX = 'stk|';

/** Letters, digits and . - = ^ only (Yahoo's symbol alphabet); never the `|` separator. */
export function cleanSymbol(v: unknown): string {
	return String(v ?? '')
		.replace(/[^A-Za-z0-9.\-=^]/g, '')
		.slice(0, 20)
		.toUpperCase();
}

/** The symbols field of a button id may hold this many characters, `+` separators included. */
export const MAX_SYMBOLS_CHARS = 36;
export const MAX_SYMBOLS = 4;

/** Clean, drop empties and duplicates, and keep as many as fit in the id. The first always stays. */
export function capSymbols(list: unknown[]): string[] {
	const out: string[] = [];
	for (const raw of list) {
		const sym = cleanSymbol(raw);
		if (!sym || out.includes(sym) || out.length >= MAX_SYMBOLS) continue;
		if ([...out, sym].join('+').length > MAX_SYMBOLS_CHARS) continue;
		out.push(sym);
	}
	return out;
}

export function encodeState(s: StockState, key: string): string {
	return [
		'stk',
		capSymbols(s.symbols).join('+') || '-',
		s.period,
		s.style,
		s.theme,
		s.volume ? '1' : '0',
		/^[A-Za-z]{3}$/.test(s.currency) ? s.currency.toUpperCase() : '-',
		/^\d{1,20}$/.test(s.user) ? s.user : '0',
		key,
	].join('|');
}

export function decodeState(id: unknown): { state: StockState; key: string } | null {
	if (typeof id !== 'string' || id.length > 100) return null;
	const p = id.split('|');
	if (p.length !== 9 || p[0] !== 'stk') return null;
	const symbols = capSymbols(p[1].split('+'));
	if (!symbols.length || symbols.join('+') !== p[1]) return null;
	if (!Object.hasOwn(PERIODS, p[2]) || !(STYLES as readonly string[]).includes(p[3])) return null;
	if (p[4] !== 'dark' && p[4] !== 'light') return null;
	if (p[5] !== '0' && p[5] !== '1') return null;
	if (p[6] !== '-' && !/^[A-Z]{3}$/.test(p[6])) return null;
	if (!/^\d{1,20}$/.test(p[7])) return null;
	return {
		state: {
			symbols,
			currency: p[6] === '-' ? '' : p[6],
			period: periodOrDefault(p[2]),
			style: styleOrDefault(p[3]),
			theme: themeOrDefault(p[4]),
			volume: p[5] === '1',
			user: p[7],
		},
		key: p[8].slice(0, 12),
	};
}

/** What a button's key does to the settings. Unknown keys change nothing (a plain refresh). */
export function applyKey(s: StockState, key: string): StockState {
	if (key.startsWith('p:')) return { ...s, period: periodOrDefault(key.slice(2)) };
	if (key === 'style') {
		const next = STYLES[(STYLES.indexOf(s.style) + 1) % STYLES.length];
		return { ...s, style: next };
	}
	if (key === 'vol') return { ...s, volume: !s.volume };
	if (key === 'theme') return { ...s, theme: s.theme === 'dark' ? 'light' : 'dark' };
	return s;
}

const STYLE_LABEL: Record<ChartStyle, string> = { area: 'Area', line: 'Line', candles: 'Candles' };
const SHORT: Record<PeriodKey, string> = {
	'1d': '1D',
	'5d': '5D',
	'1mo': '1M',
	'3mo': '3M',
	'6mo': '6M',
	ytd: 'YTD',
	'1y': '1Y',
	'5y': '5Y',
	max: 'All',
};

const PRIMARY = 1;
const SECONDARY = 2;

/** Three rows of buttons: periods (two rows), then style, volume, theme and refresh. */
export function buildComponents(s: StockState) {
	const btn = (label: string, key: string, style = SECONDARY) => ({
		type: 2,
		style,
		label,
		custom_id: encodeState(s, key),
	});
	const period = (k: PeriodKey) => btn(SHORT[k], `p:${k}`, s.period === k ? PRIMARY : SECONDARY);
	return [
		{ type: 1, components: (['1d', '5d', '1mo', '3mo', '6mo'] as PeriodKey[]).map(period) },
		{ type: 1, components: (['ytd', '1y', '5y', 'max'] as PeriodKey[]).map(period) },
		{
			type: 1,
			components: [
				// Style and volume mean nothing on a comparison (it is always lines of percent change).
				...(s.symbols.length > 1
					? []
					: [
							btn(`Style: ${STYLE_LABEL[s.style]}`, 'style'),
							btn(
								s.volume ? 'Volume: on' : 'Volume: off',
								'vol',
								s.volume ? PRIMARY : SECONDARY
							),
						]),
				btn(s.theme === 'dark' ? 'Light theme' : 'Dark theme', 'theme'),
				btn('Refresh', 'refresh'),
			],
		},
	];
}
