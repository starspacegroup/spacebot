/**
 * SvelteKit refuses to build a route file that exports anything but its own names. The unit tests
 * import these files directly, so they never see the error: only the production build does.
 * A stray `export const CAP` in a `+server.ts` once broke every deploy. Export helpers from a
 * `$lib` module, or prefix the name with `_`.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROUTE_FILE = /^\+(server|page\.server|layout\.server)\.(ts|js)$/;
const ALLOWED_VALUE = new Set([
	'GET',
	'POST',
	'PATCH',
	'PUT',
	'DELETE',
	'OPTIONS',
	'HEAD',
	'QUERY',
	'fallback',
	'load',
	'actions',
	'prerender',
	'trailingSlash',
	'csr',
	'ssr',
	'config',
	'entries',
]);

function walk(dir: string, out: string[] = []) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (ROUTE_FILE.test(name)) out.push(p);
	}
	return out;
}

/** Names a file exports as values (types are erased and allowed). */
function valueExports(src: string): string[] {
	const names: string[] = [];
	const decl = /^export\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z0-9_$]+)/gm;
	for (const m of src.matchAll(decl)) names.push(m[1]);
	for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
		for (const part of m[1].split(',')) {
			const name = part
				.trim()
				.split(/\s+as\s+/)
				.pop()
				?.trim();
			if (name && !part.trim().startsWith('type ')) names.push(name);
		}
	}
	return names;
}

describe('route files export only what SvelteKit allows', () => {
	it('has no stray exports in +server.ts, +page.server.ts or +layout.server.ts', () => {
		const bad: string[] = [];
		for (const file of walk('src/routes')) {
			for (const name of valueExports(readFileSync(file, 'utf8'))) {
				if (!ALLOWED_VALUE.has(name) && !name.startsWith('_')) bad.push(`${file}: ${name}`);
			}
		}
		expect(bad).toEqual([]);
	});
});
