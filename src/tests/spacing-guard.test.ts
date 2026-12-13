import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';

/**
 * Spacing lives on one grid: every margin, padding and gap is a multiple of 4px, or one of the
 * hairline steps 1px and 2px. The scale is --space-1 .. --space-12 in global.css. A value off the
 * grid (0.35rem, 0.6rem, 7px) is how a layout gets a gap that looks almost right and never
 * lines up with its neighbour, so this fails the build rather than waiting for someone's eye.
 */
const PROP =
	/((?<![\w-])(?:margin|padding)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|(?<![\w-])(?:row-|column-)?gap)(\s*:\s*)([^;{}\n]+);/g;
const TOKEN = /^-?(\d*\.?\d+)(rem|px)$/;

export function offGrid(value: string): boolean {
	const m = TOKEN.exec(value);
	if (!m) return false; // 0, auto, %, em, var(), calc(), clamp()… are not simple lengths
	const px = Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
	if (px === 0 || px === 1 || px === 2) return false;
	return Math.abs(px % 4) > 1e-9;
}

function sources(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) sources(p, out);
		else if (/\.(svelte|css)$/.test(name)) out.push(p);
	}
	return out;
}

describe('spacing grid', () => {
	it('accepts the scale and rejects values between steps', () => {
		for (const ok of [
			'0',
			'1px',
			'2px',
			'4px',
			'0.25rem',
			'0.5rem',
			'0.75rem',
			'1rem',
			'1.5rem',
		])
			expect(offGrid(ok), ok).toBe(false);
		for (const bad of ['3px', '7px', '0.35rem', '0.6rem', '0.9rem', '1.1rem'])
			expect(offGrid(bad), bad).toBe(true);
	});

	it('property: any multiple of 0.25rem is on the grid', () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 80 }), (n) => {
				expect(offGrid(`${n * 0.25}rem`)).toBe(false);
				expect(offGrid(`${n * 4}px`)).toBe(false);
			})
		);
	});

	it('no stylesheet or component adds a margin, padding or gap off the grid', () => {
		const found: string[] = [];
		for (const file of sources('src')) {
			const text = readFileSync(file, 'utf8');
			for (const m of text.matchAll(PROP)) {
				const bad = m[3].split(/\s+/).filter(offGrid);
				if (bad.length) {
					const line = text.slice(0, m.index).split('\n').length;
					found.push(`${file}:${line}  ${m[1]}: ${m[3].trim()}`);
				}
			}
		}
		expect(found, `off-grid spacing (use the --space-* scale):\n${found.join('\n')}`).toEqual(
			[]
		);
	});
});
