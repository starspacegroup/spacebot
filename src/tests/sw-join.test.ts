import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Run the service worker's fetch handler for one navigation. */
function handles(path: string): boolean {
	let onFetch: (event: unknown) => void = () => {};
	const self = {
		addEventListener: (name: string, fn: (event: unknown) => void) => {
			if (name === 'fetch') onFetch = fn;
		},
	};
	new Function('self', 'fetch', 'caches', readFileSync('static/sw.js', 'utf8'))(
		self,
		() => Promise.resolve(),
		{ match: () => Promise.resolve() }
	);
	let taken = false;
	onFetch({
		request: {
			method: 'GET',
			url: `https://x.test${path}`,
			mode: 'navigate',
			headers: new Headers(),
		},
		respondWith: () => (taken = true),
	});
	return taken;
}

describe('service worker and the Join address', () => {
	it('leaves a Join navigation to the browser, so its headers stay true', () => {
		expect(handles('/servers/100000000000000001/join')).toBe(false);
		expect(handles('/servers/100000000000000001')).toBe(true);
		expect(handles('/servers')).toBe(true);
	});
});
