/**
 * A server's accent colour is worked out from its icon in the browser. The inline script in
 * app.html puts the last colour back before first paint, so a reload does not flash the
 * default palette. This runs that real script against a fake page.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buttonColors } from '../lib/theme-colors.js';

const html = readFileSync(new URL('../app.html', import.meta.url), 'utf8');
const script = html
	.split(/<script>/)
	.map((part) => part.split('</script>')[0])
	.find((code) => code.includes('guild-hues'))!;

const GUILD = '100000000000000001';

function run(pathname: string, store: Record<string, string>) {
	const props = new Map<string, string>();
	const root: any = {
		dataset: {},
		style: {
			colorScheme: '',
			fontSize: '',
			setProperty: (k: string, v: string) => props.set(k, v),
		},
	};
	new Function('document', 'localStorage', 'location', 'window', script)(
		{ documentElement: root },
		{ getItem: (k: string) => store[k] ?? null },
		{ pathname },
		{ matchMedia: () => ({ matches: true }), addEventListener: () => {} }
	);
	return { props, root };
}

const entry = (hue: number) => ({
	icon: 'x',
	hue,
	...(({ btn, hover }) => ({ btn, hover }))(buttonColors(hue)),
});
const store = (guilds: Record<string, unknown>) => ({
	'spacebot:guild-hues:v1': JSON.stringify(guilds),
});

describe('app.html pre-paint script', () => {
	it('sets the stored accent colour on a server page', () => {
		const { props } = run(`/admin/${GUILD}/settings`, store({ [GUILD]: entry(200) }));
		expect(props.get('--hue')).toBe('200');
		expect(props.get('--color-primary-button')).toBe(buttonColors(200).btn);
		expect(props.get('--color-primary-button-hover')).toBe(buttonColors(200).hover);
	});

	it('sets nothing on other pages, for another server, or without stored colours', () => {
		expect(run('/account', store({ [GUILD]: entry(200) })).props.size).toBe(0);
		expect(run(`/admin/${GUILD}`, store({ '100000000000000002': entry(10) })).props.size).toBe(
			0
		);
		expect(run(`/admin/${GUILD}`, store({ [GUILD]: { icon: 'x', hue: 200 } })).props.size).toBe(
			0
		);
		expect(run(`/admin/${GUILD}`, {}).props.size).toBe(0);
	});

	it('survives broken storage and still sets the theme', () => {
		const { props, root } = run(`/admin/${GUILD}`, { 'spacebot:guild-hues:v1': '{oops' });
		expect(props.size).toBe(0);
		expect(root.dataset.theme).toBe('dark');
	});

	it('keeps white button text readable at every hue', () => {
		for (let hue = 0; hue < 360; hue += 5)
			expect(buttonColors(hue).lightness).toBeGreaterThanOrEqual(20);
	});
});
