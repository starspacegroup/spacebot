/** /chart settings per server (migration 0110). */

import {
	PERIODS,
	STYLES,
	THEMES,
	periodOrDefault,
	styleOrDefault,
	themeOrDefault,
	type ChartStyle,
	type ChartTheme,
	type PeriodKey,
} from '../server/stock-chart-core.js';
import { normalizeHex } from '../server/stock-branding.js';

export const MAX_STYLE_HINT = 80;

export interface StockSettings {
	use_branding: boolean;
	show_badge: boolean;
	accent_color: string | null;
	bg_color: string | null;
	up_color: string | null;
	down_color: string | null;
	style_hint: string | null;
	default_period: PeriodKey;
	default_style: ChartStyle;
	default_theme: ChartTheme;
	default_volume: boolean;
	icon_hash: string | null;
	icon_accent: string | null;
}

export const DEFAULT_STOCK_SETTINGS: StockSettings = {
	use_branding: true,
	show_badge: true,
	accent_color: null,
	bg_color: null,
	up_color: null,
	down_color: null,
	style_hint: null,
	default_period: '1mo',
	default_style: 'area',
	default_theme: 'dark',
	default_volume: false,
	icon_hash: null,
	icon_accent: null,
};

export async function getStockSettings(db: any, guildId: string): Promise<StockSettings> {
	if (!db) return { ...DEFAULT_STOCK_SETTINGS };
	const r: any = await db
		.prepare('SELECT * FROM stock_settings WHERE guild_id = ?')
		.bind(guildId)
		.first()
		.catch(() => null);
	if (!r) return { ...DEFAULT_STOCK_SETTINGS };
	return {
		use_branding: r.use_branding !== 0,
		show_badge: r.show_badge !== 0,
		accent_color: normalizeHex(r.accent_color),
		bg_color: normalizeHex(r.bg_color),
		up_color: normalizeHex(r.up_color),
		down_color: normalizeHex(r.down_color),
		style_hint: r.style_hint ?? null,
		default_period: periodOrDefault(r.default_period),
		default_style: styleOrDefault(r.default_style),
		default_theme: themeOrDefault(r.default_theme),
		default_volume: r.default_volume === 1,
		icon_hash: r.icon_hash ?? null,
		icon_accent: r.icon_accent ?? null,
	};
}

/** A form value to a stored color: empty means "not set", anything else must be a hex color. */
export function parseColorField(v: unknown): { value: string | null } | { error: string } {
	const raw = String(v ?? '').trim();
	if (!raw) return { value: null };
	const hex = normalizeHex(raw);
	return hex
		? { value: hex }
		: { error: `“${raw.slice(0, 20)}” is not a color. Use a hex color like #5865f2.` };
}

export function parseStyleHint(v: unknown): string | null {
	const t = String(v ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.trim()
		.slice(0, MAX_STYLE_HINT);
	return t || null;
}

export interface StockSettingsInput {
	use_branding: boolean;
	show_badge: boolean;
	accent_color: string | null;
	bg_color: string | null;
	up_color: string | null;
	down_color: string | null;
	style_hint: string | null;
	default_period: string;
	default_style: string;
	default_theme: string;
	default_volume: boolean;
}

export async function saveStockSettings(
	db: any,
	guildId: string,
	s: StockSettingsInput,
	userId: string
) {
	const period = Object.hasOwn(PERIODS, s.default_period) ? s.default_period : '1mo';
	const style = (STYLES as readonly string[]).includes(s.default_style)
		? s.default_style
		: 'area';
	const theme = (THEMES as readonly string[]).includes(s.default_theme)
		? s.default_theme
		: 'dark';
	await db
		.prepare(
			`INSERT INTO stock_settings (guild_id, use_branding, show_badge, accent_color, bg_color,
			   up_color, down_color, style_hint, default_period, default_style, default_theme,
			   default_volume, updated_by, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
			 ON CONFLICT(guild_id) DO UPDATE SET
			   use_branding = excluded.use_branding, show_badge = excluded.show_badge,
			   accent_color = excluded.accent_color, bg_color = excluded.bg_color,
			   up_color = excluded.up_color, down_color = excluded.down_color,
			   style_hint = excluded.style_hint, default_period = excluded.default_period,
			   default_style = excluded.default_style, default_theme = excluded.default_theme,
			   default_volume = excluded.default_volume, updated_by = excluded.updated_by,
			   updated_at = excluded.updated_at`
		)
		.bind(
			guildId,
			s.use_branding ? 1 : 0,
			s.show_badge ? 1 : 0,
			s.accent_color,
			s.bg_color,
			s.up_color,
			s.down_color,
			s.style_hint,
			period,
			style,
			theme,
			s.default_volume ? 1 : 0,
			userId
		)
		.run();
}

/** Remember the color read from an icon. `accent` null is stored as '' ("looked, found none"). */
export async function saveIconAccent(
	db: any,
	guildId: string,
	hash: string,
	accent: string | null
) {
	await db
		.prepare(
			`INSERT INTO stock_settings (guild_id, icon_hash, icon_accent) VALUES (?, ?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET icon_hash = excluded.icon_hash, icon_accent = excluded.icon_accent`
		)
		.bind(guildId, hash, accent ?? '')
		.run();
}
