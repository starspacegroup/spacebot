import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';

// The tests run in Node with no DOM and without the Svelte plugin, so the editor page cannot be
// mounted here. This compiles it for the browser and for the server and fails on any compiler
// error or warning (accessibility included). What it cannot show: how the page looks, and
// dragging with a real pointer. The maths behind both is tested in release-brand-editor.test.ts.
const FILE = 'src/routes/admin/[serverId]/releases/brand/+page.svelte';
const source = readFileSync(FILE, 'utf8');

describe('the brand editor page', () => {
	for (const generate of ['client', 'server'] as const)
		it(`compiles for the ${generate} with no warnings`, () => {
			const out = compile(source, { filename: FILE, generate, runes: true });
			expect(out.warnings.map((w) => `${w.code}: ${w.message}`)).toEqual([]);
			expect(out.js.code.length).toBeGreaterThan(1000);
		});

	it('draws text at a percent of the picture height, the way the video does', () => {
		expect(source).toMatch(/font-size="\{l\.size\}cqh"/);
		expect(source).toMatch(/container-type: size/);
	});

	it('uses the shared Switch for the on/off setting, not a bare checkbox', () => {
		expect(source).toContain("import Switch from '$lib/components/Switch.svelte'");
		expect(source).not.toMatch(/type=["']checkbox["']/);
	});
});
