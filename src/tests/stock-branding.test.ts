import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import {
	accentFromPixels,
	accentFromText,
	contrast,
	derivePalette,
	ensureContrast,
	normalizeHex,
} from '../lib/server/stock-branding.js';
import { buildStockSvg } from '../lib/server/stock-chart-core.js';
import { parseColorField, parseStyleHint } from '../lib/db/stock-settings.js';

vi.mock('../lib/db/guild-metadata.js', () => ({ getGuildMetadata: vi.fn() }));
vi.mock('../lib/server/safe-fetch.js', () => ({ safeFetch: vi.fn() }));
vi.mock('../lib/svg-to-png.js', () => ({ svgToPixels: vi.fn(), svgToPng: vi.fn() }));
import { getGuildMetadata } from '../lib/db/guild-metadata.js';
import { safeFetch } from '../lib/server/safe-fetch.js';
import { svgToPixels } from '../lib/svg-to-png.js';
import { loadBranding } from '../lib/server/stock-branding-io.js';

const hex = fc.stringMatching(/^[0-9a-f]{6}$/).map((h) => `#${h}`);

/** A fake D1 holding one settings row. */
function fakeDb(row: any = null) {
	const state: any = { row, writes: [] as any[] };
	return {
		state,
		prepare: (sql: string) => ({
			bind: (...a: any[]) => ({
				first: async () => state.row,
				run: async () => {
					state.writes.push({ sql, a });
					return {};
				},
			}),
		}),
	};
}
const GUILD = '123456789012345678';

describe('colors', () => {
	it('normalizes hex and rejects the rest', () => {
		expect(normalizeHex('#ABC')).toBe('#aabbcc');
		expect(normalizeHex('5865F2')).toBe('#5865f2');
		for (const bad of ['', '#12', 'red', '#gggggg', null, 5, '#1234567'])
			expect(normalizeHex(bad)).toBeNull();
	});
	it('ensureContrast always reaches the target against any background', () => {
		fc.assert(
			fc.property(hex, hex, (c, bg) => {
				expect(contrast(ensureContrast(c, bg, 3), bg)).toBeGreaterThanOrEqual(3 - 1e-9);
			})
		);
	});
	it('every palette keeps text, muted, up, down and accent readable', () => {
		fc.assert(
			fc.property(
				hex,
				hex,
				fc.constantFrom('dark', 'light'),
				fc.boolean(),
				(accent, bg, theme, ownBg) => {
					const p = derivePalette(theme as any, { accent, bg: ownBg ? bg : null });
					// A mid-tone background cannot give 7:1 to anything; then the best of black and white.
					const best = Math.max(contrast('#ffffff', p.bg), contrast('#000000', p.bg));
					const ok = (c: string, want: number) =>
						expect(contrast(c, p.bg)).toBeGreaterThanOrEqual(
							Math.min(want, best) - 1e-9
						);
					ok(p.text, 7);
					ok(p.muted, 4.5);
					ok(p.up, 3);
					ok(p.down, 3);
					ok(p.accent!, 3);
				}
			)
		);
	});
	it('no branding gives the plain palette; garbage colors are ignored', () => {
		expect(derivePalette('dark', null).accent).toBeNull();
		expect(derivePalette('dark', { accent: 'nope', up: 'x' })).toEqual(
			derivePalette('dark', null)
		);
	});
	it('leaves up and down alone unless the owner sets them', () => {
		const p = derivePalette('dark', { accent: '#7c5cff' });
		expect(p.up).toBe(derivePalette('dark', null).up);
		expect(derivePalette('dark', { up: '#00ffff' }).up).toBe('#00ffff');
	});
});

describe('where the accent comes from', () => {
	const px = (r: number, g: number, b: number, a = 255, n = 50) =>
		Array.from({ length: n }, () => [r, g, b, a]).flat();
	it('reads the logo color, not its white or black background', () => {
		const rgba = [
			...px(255, 255, 255, 255, 300),
			...px(0, 0, 0, 255, 300),
			...px(30, 120, 255, 255, 60),
		];
		const c = accentFromPixels(rgba)!;
		expect(c).toBe('#1e78ff');
	});
	it('says nothing for a grey, empty or transparent icon', () => {
		expect(accentFromPixels(px(128, 128, 128, 255, 500))).toBeNull();
		expect(accentFromPixels(px(255, 0, 0, 0, 500))).toBeNull();
		expect(accentFromPixels([])).toBeNull();
	});
	it('takes a theme from text only when it is clear', () => {
		expect(accentFromText('A cozy place under the stars and the galaxy')).toBe('#7c5cff');
		expect(accentFromText('Deep blue ocean vibes')).toBe('#2f8cff');
	});
	it('says nothing for text with no theme, or a tie', () => {
		expect(accentFromText('Welcome! Be kind. Rules in #rules.')).toBeNull();
		expect(accentFromText('ocean and forest')).toBeNull();
		expect(accentFromText('')).toBeNull();
		expect(accentFromText(undefined)).toBeNull();
	});
	it('never throws on any input', () => {
		fc.assert(fc.property(fc.anything(), (v) => void accentFromText(v)));
	});
});

describe('settings input', () => {
	it('parses color fields', () => {
		expect(parseColorField('')).toEqual({ value: null });
		expect(parseColorField('#ABCDEF')).toEqual({ value: '#abcdef' });
		expect(parseColorField('blue')).toHaveProperty('error');
	});
	it('cleans the style hint', () => {
		expect(parseStyleHint('  neon\n\tcity ')).toBe('neon  city');
		expect(parseStyleHint('x'.repeat(500))!.length).toBe(80);
		expect(parseStyleHint('   ')).toBeNull();
	});
});

describe('chart with branding', () => {
	const series = {
		symbol: 'AAPL',
		name: 'Apple',
		currency: 'USD',
		exchange: 'X',
		gmtOffset: 0,
		points: Array.from({ length: 20 }, (_, i) => ({
			t: i,
			o: 10 + i,
			h: 12 + i,
			l: 9 + i,
			c: 11 + i,
			v: 100,
		})),
	};
	it('puts the accent and the server name in the SVG', () => {
		const svg = buildStockSvg(series, {
			period: '1mo',
			style: 'area',
			theme: 'dark',
			volume: false,
			branding: { accent: '#7c5cff', serverName: 'Cosmic <Cafe>' },
		});
		expect(svg).toContain('#7c5cff');
		expect(svg).toContain('Cosmic &lt;Cafe&gt;');
	});
	it('survives an icon that is not an image', () => {
		const svg = buildStockSvg(series, {
			period: '1mo',
			style: 'line',
			theme: 'light',
			volume: true,
			branding: { accent: '#123456', serverName: 'S', iconBytes: new Uint8Array([1, 2, 3]) },
		});
		expect(svg.startsWith('<svg')).toBe(true);
	});
});

describe('loadBranding precedence', () => {
	const meta = (o: any = {}) =>
		vi
			.mocked(getGuildMetadata)
			.mockResolvedValue({
				name: 'Cosmic Cafe',
				icon: 'abc123',
				description: '',
				...o,
			} as any);
	const icon = () =>
		vi.mocked(safeFetch).mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
	const pixels = (r: number, g: number, b: number) =>
		vi
			.mocked(svgToPixels)
			.mockResolvedValue(
				new Uint8Array(Array.from({ length: 200 }, () => [r, g, b, 255]).flat()) as any
			);

	it("an owner's accent beats everything", async () => {
		meta({ description: 'ocean' });
		const r = await loadBranding(
			fakeDb({ accent_color: '#112233', style_hint: 'forest' }),
			GUILD,
			'http://x'
		);
		expect(r.source).toBe('owner');
		expect(r.branding?.accent).toBe('#112233');
	});
	it('a style hint beats the icon', async () => {
		meta();
		const r = await loadBranding(fakeDb({ style_hint: 'forest' }), GUILD, 'http://x');
		expect(r.source).toBe('hint');
	});
	it('reads the icon, and remembers it by hash', async () => {
		meta();
		icon();
		pixels(30, 120, 255);
		const db = fakeDb(null);
		const r = await loadBranding(db, GUILD, 'http://x');
		expect(r.source).toBe('icon');
		expect(r.branding?.accent).toBe('#1e78ff');
		expect(db.state.writes[0].a).toEqual([GUILD, 'abc123', '#1e78ff']);
	});
	it('uses the cached icon color without fetching the icon for it', async () => {
		meta();
		vi.mocked(safeFetch).mockClear();
		const r = await loadBranding(
			fakeDb({ icon_hash: 'abc123', icon_accent: '#ff0000' }),
			GUILD,
			'http://x',
			{ needIcon: false }
		);
		expect(r.branding?.accent).toBe('#ff0000');
		expect(safeFetch).not.toHaveBeenCalled();
	});
	it('falls to the description only when the icon has no color, and only if it names a theme', async () => {
		meta({ description: 'A calm ocean of friends' });
		icon();
		pixels(128, 128, 128);
		expect((await loadBranding(fakeDb(null), GUILD, 'http://x')).source).toBe('description');
		meta({ description: 'Be nice. Have fun.' });
		const none = await loadBranding(fakeDb(null), GUILD, 'http://x');
		expect(none.source).toBe('none');
		expect(none.branding?.accent ?? null).toBeNull();
	});
	it('turning branding off stops icon and description, not the owner color', async () => {
		meta({ description: 'ocean' });
		const r = await loadBranding(
			fakeDb({ use_branding: 0, accent_color: '#abcdef' }),
			GUILD,
			'http://x'
		);
		expect(r.source).toBe('owner');
		expect(r.branding?.serverName).toBeNull();
		const off = await loadBranding(fakeDb({ use_branding: 0 }), GUILD, 'http://x');
		expect(off.source).toBe('none');
	});
});
