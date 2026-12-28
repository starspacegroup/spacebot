import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { readSaved, save, clearSaved, KEEP_ENTRIES, KEEP_MS } from './local-cache.js';

function memory() {
	const map = new Map<string, string>();
	return {
		map,
		get length() {
			return map.size;
		},
		key: (i: number) => [...map.keys()][i] ?? null,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
	};
}

describe('saved statistics', () => {
	it('property: never over the limit, newest always readable, other keys untouched', () => {
		fc.assert(
			fc.property(fc.array(fc.string({ maxLength: 6 }), { maxLength: 40 }), (keys) => {
				const store = memory();
				store.setItem('theme', 'dark');
				keys.forEach((key, i) => {
					save(key, { i }, 1000 + i, store);
					expect(readSaved(key, 1000 + i, store)?.data).toEqual({ i });
					expect(store.map.size - 1).toBeLessThanOrEqual(KEEP_ENTRIES);
				});
				clearSaved(store);
				expect([...store.map.keys()]).toEqual(['theme']);
			})
		);
	});

	it('forgets old and unreadable entries, and survives blocked storage', () => {
		const store = memory();
		save('a', { n: 1 }, 0, store);
		expect(readSaved('a', KEEP_MS + 1, store)).toBeNull();
		store.setItem('sb:stats:v1:b', '{not json');
		expect(readSaved('b', 0, store)).toBeNull();
		const full = {
			...memory(),
			setItem: () => {
				throw new Error('quota');
			},
		};
		expect(() => save('a', { n: 1 }, 0, full)).not.toThrow();
	});
});
