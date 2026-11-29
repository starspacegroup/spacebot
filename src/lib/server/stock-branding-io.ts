/**
 * Gather a server's look for /chart: settings from D1, name, icon and description from the
 * guild metadata the bot already keeps, the icon from Discord's CDN. The color logic is pure and
 * lives in stock-branding.ts.
 */

import { getGuildMetadata } from '../db/guild-metadata.js';
import { getStockSettings, saveIconAccent, type StockSettings } from '../db/stock-settings.js';
import { safeFetch } from './safe-fetch.js';
import { svgToPixels } from '../svg-to-png.js';
import { log } from '../log.js';
import { accentFromPixels, accentFromText, type Branding } from './stock-branding.js';

export type AccentSource = 'owner' | 'hint' | 'icon' | 'description' | 'none';

const ICON_MAX_BYTES = 512 * 1024;

export function iconUrl(
	guildId: string,
	hash: string | null | undefined,
	size = 64
): string | null {
	if (!hash || !/^[a-z0-9_]+$/i.test(hash) || !/^\d{17,20}$/.test(guildId)) return null;
	return `https://cdn.discordapp.com/icons/${guildId}/${hash}.png?size=${size}`;
}

async function fetchIcon(guildId: string, hash: string): Promise<Uint8Array | null> {
	const url = iconUrl(guildId, hash);
	if (!url) return null;
	try {
		const res = await safeFetch(url, {}, { maxBytes: ICON_MAX_BYTES, timeoutMs: 5000 });
		if (!res.ok) return null;
		return new Uint8Array(await res.arrayBuffer());
	} catch {
		return null;
	}
}

function toBase64(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i += 8192)
		bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
	return btoa(bin);
}

/** The icon's dominant color, read by drawing it small. Null when it has no real color. */
export async function iconAccent(bytes: Uint8Array, origin: string): Promise<string | null> {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><image href="data:image/png;base64,${toBase64(bytes)}" width="32" height="32"/></svg>`;
	try {
		return accentFromPixels(await svgToPixels(svg, origin, 32));
	} catch (err) {
		log.warn('[Stock] Could not read the icon color:', err);
		return null;
	}
}

export interface Resolved {
	branding: Branding | null;
	source: AccentSource;
	settings: StockSettings;
}

/**
 * Settings plus branding for one server. `needIcon` is false for the dashboard's read, which
 * wants the color and its source but not the picture.
 */
export async function loadBranding(
	db: any,
	guildId: string,
	origin: string,
	{ needIcon = true }: { needIcon?: boolean } = {}
): Promise<Resolved> {
	const settings = await getStockSettings(db, guildId);
	const meta: any = await getGuildMetadata(db, guildId).catch(() => null);
	const own = {
		bg: settings.bg_color,
		up: settings.up_color,
		down: settings.down_color,
	};

	let accent: string | null = null;
	let source: AccentSource = 'none';
	let iconBytes: Uint8Array | null = null;
	const hash: string | null = meta?.icon ?? null;

	if (settings.accent_color) {
		accent = settings.accent_color;
		source = 'owner';
	}
	if (!accent) {
		const h = accentFromText(settings.style_hint);
		if (h) ((accent = h), (source = 'hint'));
	}
	if (settings.use_branding) {
		if (!accent && hash) {
			if (settings.icon_hash === hash && settings.icon_accent !== null) {
				if (settings.icon_accent) ((accent = settings.icon_accent), (source = 'icon'));
			} else {
				iconBytes = await fetchIcon(guildId, hash);
				const found = iconBytes ? await iconAccent(iconBytes, origin) : null;
				if (iconBytes) await saveIconAccent(db, guildId, hash, found).catch(() => {});
				if (found) ((accent = found), (source = 'icon'));
			}
		}
		if (!accent) {
			const d = accentFromText(meta?.description);
			if (d) ((accent = d), (source = 'description'));
		}
	}

	if (needIcon && settings.use_branding && settings.show_badge && hash && !iconBytes) {
		iconBytes = await fetchIcon(guildId, hash);
	}
	const badge = settings.use_branding && settings.show_badge;
	const branding: Branding | null =
		accent || own.bg || own.up || own.down || (badge && (meta?.name || iconBytes))
			? {
					accent,
					...own,
					serverName: badge ? (meta?.name ?? null) : null,
					iconBytes: badge && needIcon ? iconBytes : null,
				}
			: null;
	return { branding, source, settings };
}
