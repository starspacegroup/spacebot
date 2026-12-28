/**
 * The last statistics this browser saw, so a page can draw them at once and refresh behind.
 * Keys start with the signed-in user's id, and everything is dropped on sign-out.
 * Storage that is missing, full or blocked only costs speed.
 */

const PREFIX = 'sb:stats:v1:';
export const KEEP_ENTRIES = 12;
export const KEEP_MS = 7 * 86_400_000;

type Store = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
export type Saved<T = any> = { savedAt: number; data: T };

function browserStore(): Store | null {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

const ownKeys = (store: Store) =>
	Array.from({ length: store.length }, (_, i) => store.key(i) ?? '').filter((k) =>
		k.startsWith(PREFIX)
	);

function parse(store: Store, fullKey: string): Saved | null {
	try {
		const entry = JSON.parse(store.getItem(fullKey) ?? 'null');
		return entry && typeof entry.savedAt === 'number' && entry.data ? entry : null;
	} catch {
		return null;
	}
}

export function readSaved<T = any>(
	key: string,
	now = Date.now(),
	store = browserStore()
): Saved<T> | null {
	if (!store) return null;
	const entry = parse(store, PREFIX + key);
	return entry && now - entry.savedAt <= KEEP_MS ? entry : null;
}

export function save(key: string, data: unknown, now = Date.now(), store = browserStore()) {
	if (!store || !data) return;
	try {
		// Make room first: oldest and unreadable entries go.
		const others = ownKeys(store)
			.filter((k) => k !== PREFIX + key)
			.map((k) => ({ k, at: parse(store, k)?.savedAt ?? 0 }))
			.sort((a, b) => b.at - a.at);
		others.forEach(({ k, at }, i) => {
			if (i >= KEEP_ENTRIES - 1 || now - at > KEEP_MS) store.removeItem(k);
		});
		store.setItem(PREFIX + key, JSON.stringify({ savedAt: now, data }));
	} catch {
		// Full or blocked.
	}
}

export function clearSaved(store = browserStore()) {
	if (!store) return;
	try {
		ownKeys(store).forEach((k) => store.removeItem(k));
	} catch {
		// Blocked.
	}
}
