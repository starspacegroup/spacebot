/**
 * /chart: a price chart for a ticker or company name, with buttons to change it.
 *
 *   /chart symbol:AAPL [period:1mo] [style:area|line|candles] [volume:true] [theme:dark|light]
 *
 * Off until a server turns it on from Commands (migration 0109, same as /topic). Data comes from
 * Yahoo Finance's public chart endpoint (no key, unofficial: it can change or throttle). The
 * scene is built by stock-chart-core.ts with svjeez, rasterized by resvg, and posted as a PNG.
 */

import { safeFetch } from './safe-fetch.js';
import { svgToPng } from '../svg-to-png.js';
import { log } from '../log.js';
import { getStockSettings } from '../db/stock-settings.js';
import { loadBranding } from './stock-branding-io.js';
import { normalizeHex } from './stock-branding.js';
import { buildCompareSvg, MAX_COMPARE } from './stock-compare-core.js';
import {
	convertSeries,
	forexSymbol,
	isCurrencyCode,
	majorOf,
	rateSymbol,
} from './stock-currency.js';
import {
	CREDIT,
	PERIODS,
	buildStockSvg,
	parseYahooChart,
	periodOrDefault,
	styleOrDefault,
	themeOrDefault,
	type Series,
} from './stock-chart-core.js';
import {
	STOCK_PREFIX,
	applyKey,
	buildComponents,
	capSymbols,
	cleanSymbol,
	decodeState,
	type StockState,
} from './stock-state.js';

const YAHOO = 'https://query1.finance.yahoo.com';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; SpaceBot)', Accept: 'application/json' };
const KINDS = new Set([
	'EQUITY',
	'ETF',
	'INDEX',
	'CRYPTOCURRENCY',
	'CURRENCY',
	'MUTUALFUND',
	'FUTURE',
]);
const NO_MENTIONS = { parse: [] as string[] };

export class StockError extends Error {}

/**
 * Which search result to chart. An exact symbol wins; then a crypto coin whose symbol is the query
 * against USD ("btc" gives BTC-USD); then the first result Yahoo ranked.
 */
export function pickQuote(quotes: any[], q: string): string | null {
	const usable = quotes.filter((x) => typeof x?.symbol === 'string' && KINDS.has(x.quoteType));
	const up = q.trim().toUpperCase();
	const pick =
		usable.find((x) => x.symbol.toUpperCase() === up) ??
		usable.find(
			(x) => x.quoteType === 'CRYPTOCURRENCY' && x.symbol.toUpperCase() === `${up}-USD`
		) ??
		usable[0];
	return pick ? cleanSymbol(pick.symbol) : null;
}

/** A ticker, a company name, a coin or a currency pair ("EUR/USD") to a Yahoo symbol. */
export async function resolveSymbol(query: string): Promise<string> {
	const q = query.trim().slice(0, 60);
	if (!q) throw new StockError('Give me a ticker or a company name.');
	const pair = forexSymbol(q);
	if (pair) return pair;
	const res = await safeFetch(
		`${YAHOO}/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`,
		{ headers: HEADERS }
	);
	if (!res.ok) throw new StockError("I couldn't reach the price service. Try again soon.");
	const found = pickQuote(((await res.json()) as any)?.quotes ?? [], q);
	if (!found) throw new StockError(`I couldn't find "${q.slice(0, 40)}". Try the ticker symbol.`);
	return found;
}

/** Split "MSFT, GOOG vs bitcoin" into names. */
export function splitCompare(v: unknown): string[] {
	return String(v ?? '')
		.split(/[,;]|\bvs\.?\b|\band\b/i)
		.map((x) => x.trim())
		.filter(Boolean)
		.slice(0, MAX_COMPARE - 1);
}

export async function fetchSeries(symbol: string, period: keyof typeof PERIODS): Promise<Series> {
	const { range, interval } = PERIODS[period];
	const res = await safeFetch(
		`${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`,
		{ headers: HEADERS },
		{ maxBytes: 2 * 1024 * 1024 }
	);
	if (res.status === 404) throw new StockError(`No prices for ${symbol}.`);
	if (!res.ok) throw new StockError("I couldn't reach the price service. Try again soon.");
	const series = parseYahooChart(await res.json());
	if (!series) throw new StockError(`${symbol} has no prices for ${PERIODS[period].label}.`);
	if (!series.symbol) series.symbol = symbol;
	return series;
}

/** Edit the original reply: the chart image plus its buttons, or a plain message on failure. */
async function editOriginal(
	applicationId: string,
	token: string,
	botToken: string,
	payload: Record<string, unknown>,
	png?: Uint8Array
) {
	const url = `https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`;
	const headers: Record<string, string> = { Authorization: `Bot ${botToken}` };
	let body: BodyInit;
	if (png) {
		const form = new FormData();
		form.append('payload_json', JSON.stringify(payload));
		form.append('files[0]', new Blob([png as BlobPart], { type: 'image/png' }), 'chart.png');
		body = form;
	} else {
		headers['Content-Type'] = 'application/json';
		body = JSON.stringify(payload);
	}
	const res = await fetch(url, { method: 'PATCH', headers, body });
	if (!res.ok) log.error('[Stock] Failed to edit response:', await res.text().catch(() => ''));
}

type Env = {
	applicationId: string;
	token: string;
	botToken: string;
	origin: string;
	db: any;
	guildId: string;
};

function embedColor(accent: string | null | undefined, theme: string): number {
	const hex = normalizeHex(accent);
	if (hex) return parseInt(hex.slice(1), 16);
	return theme === 'dark' ? 0x161c24 : 0xf6f8fa;
}

/**
 * Put every series in one currency: the one asked for, or (for a comparison) the first symbol's,
 * since percent changes in different currencies would not compare. Rates come from Yahoo's
 * `<FROM><TO>=X` series over the same period.
 */
async function convertAll(list: Series[], state: StockState): Promise<Series[]> {
	const target = state.currency
		? state.currency.toUpperCase()
		: list.length > 1
			? majorOf(list[0].currency).code
			: '';
	if (!target) return list;
	const rates = new Map<string, Promise<Series>>();
	return Promise.all(
		list.map(async (s) => {
			const { code, factor } = majorOf(s.currency || target);
			if (code === target && factor === 1) return s;
			let rate: Series | null = null;
			if (code !== target) {
				if (!rates.has(code))
					rates.set(code, fetchSeries(rateSymbol(code, target), state.period));
				rate = await rates.get(code)!.catch(() => {
					throw new StockError(`I couldn't get the ${code} to ${target} rate.`);
				});
			}
			return convertSeries(s, rate, target, factor);
		})
	);
}

/** Draw the chart for these settings and put it in the message. */
async function draw(state: StockState, ctx: Env) {
	try {
		const fetched = await Promise.all(
			state.symbols.map((sym) => fetchSeries(sym, state.period))
		);
		const list = await convertAll(fetched, state);
		const series = list[0];
		// A server's look is a nicety: if it cannot be read, the chart still draws, plain.
		const look = await loadBranding(ctx.db, ctx.guildId, ctx.origin).catch((err) => {
			log.warn('[Stock] Branding unavailable:', err);
			return null;
		});
		const scene = { ...state, branding: look?.branding ?? null };
		const svg = list.length > 1 ? buildCompareSvg(list, scene) : buildStockSvg(series, scene);
		const png = await svgToPng(svg, ctx.origin, { width: 1000 });
		await editOriginal(
			ctx.applicationId,
			ctx.token,
			ctx.botToken,
			{
				content: '',
				embeds: [
					{
						color: embedColor(look?.branding?.accent, state.theme),
						image: { url: 'attachment://chart.png' },
						footer: { text: CREDIT },
					},
				],
				attachments: [
					{
						id: 0,
						filename: 'chart.png',
						description: `${list.map((x) => x.symbol).join(' vs ')} chart`,
					},
				],
				components: buildComponents(state),
				allowed_mentions: NO_MENTIONS,
			},
			png
		);
	} catch (err: any) {
		if (!(err instanceof StockError)) log.error('[Stock] Chart failed:', err);
		const message =
			err instanceof StockError
				? err.message
				: 'Something went wrong drawing that chart. Try again.';
		// Keep the buttons on a failed redraw so the person can pick another period.
		await editOriginal(ctx.applicationId, ctx.token, ctx.botToken, {
			content: `⚠️ ${message}`,
			embeds: [],
			attachments: [],
			components: state.symbols.length ? buildComponents(state) : [],
			allowed_mentions: NO_MENTIONS,
		});
	}
}

/** `/chart`: answer at once with "thinking", draw in the background. */
export function handleStockCommand(
	body: any,
	env: { botToken?: string; origin: string; db?: any },
	after: (work: Promise<unknown>) => void
) {
	const user = String(body.member?.user?.id ?? body.user?.id ?? '0');
	const opts = Object.fromEntries((body.data?.options ?? []).map((o: any) => [o.name, o.value]));
	if (!env.botToken) {
		return {
			type: 4,
			data: { content: 'Stock charts are not set up on this bot.', flags: 64 },
		};
	}
	const ctx: Env = {
		applicationId: body.application_id,
		token: body.token,
		botToken: env.botToken,
		origin: env.origin,
		db: env.db,
		guildId: String(body.guild_id ?? ''),
	};
	after(
		(async () => {
			try {
				const names = [String(opts.symbol ?? ''), ...splitCompare(opts.compare)];
				const resolved = await Promise.all(names.map(resolveSymbol));
				const symbols = capSymbols(resolved);
				const currency = String(opts.currency ?? '')
					.trim()
					.toUpperCase();
				if (currency && !isCurrencyCode(currency)) {
					throw new StockError(
						`“${currency.slice(0, 10)}” is not a currency code. Try USD, EUR, GBP or JPY.`
					);
				}
				// What the server set as its defaults fills in anything the person left blank.
				const dflt = await getStockSettings(env.db, ctx.guildId);
				await draw(
					{
						symbols,
						currency,
						period: periodOrDefault(opts.period ?? dflt.default_period),
						style: styleOrDefault(opts.style ?? dflt.default_style),
						theme: themeOrDefault(opts.theme ?? dflt.default_theme),
						volume:
							opts.volume === undefined ? dflt.default_volume : opts.volume === true,
						user,
					},
					ctx
				);
			} catch (err: any) {
				await editOriginal(ctx.applicationId, ctx.token, ctx.botToken, {
					content: `⚠️ ${err instanceof StockError ? err.message : 'Something went wrong. Try again.'}`,
					allowed_mentions: NO_MENTIONS,
				});
			}
		})()
	);
	return { type: 5, data: {} };
}

export const isStockComponent = (id: unknown) =>
	typeof id === 'string' && id.startsWith(STOCK_PREFIX);

/** A button click: only the person who ran the command may change their chart. */
export function handleStockComponent(
	body: any,
	env: { botToken?: string; origin: string; db?: any },
	after: (work: Promise<unknown>) => void
) {
	const decoded = decodeState(body.data?.custom_id);
	const clicker = String(body.member?.user?.id ?? body.user?.id ?? '');
	if (!decoded || !env.botToken) {
		return {
			type: 4,
			data: { content: 'That chart has expired. Run /chart again.', flags: 64 },
		};
	}
	if (decoded.state.user !== '0' && decoded.state.user !== clicker) {
		return {
			type: 4,
			data: {
				content: 'Those buttons are for whoever ran the command. Try /chart yourself.',
				flags: 64,
			},
		};
	}
	const next = applyKey(decoded.state, decoded.key);
	after(
		draw(next, {
			applicationId: body.application_id,
			token: body.token,
			botToken: env.botToken,
			origin: env.origin,
			db: env.db,
			guildId: String(body.guild_id ?? ''),
		})
	);
	return { type: 6 };
}
