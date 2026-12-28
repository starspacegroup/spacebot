/**
 * The statistics page's answers, kept where every server instance can read them.
 *
 * The in-memory cache in stats-page-data.ts lives in one Worker instance. Someone opening
 * the page usually lands on an instance that never saw it, so nearly every first load paid
 * for the whole pipeline. The Workers Cache API is shared by every instance in the same
 * data centre, so a page loaded a minute ago anywhere there is now instant.
 *
 * Only data for the server named in the key is stored, and callers read it only after they
 * have checked the caller manages that server. Where there is no Cache API (local dev,
 * tests) every call quietly does nothing.
 */

const ORIGIN = 'https://stats-cache.spacebot.internal/';
/** Longest an entry is kept; callers still decide how old is too old to use. */
const KEEP_SECONDS = 24 * 60 * 60;

type Entry = { cachedAt: number; data: any };

function store(): any | null {
	const c = (globalThis as any).caches;
	return c?.default ?? null;
}

const urlFor = (key: string) => ORIGIN + encodeURIComponent(key);

export async function readSharedStats(key: string): Promise<Entry | null> {
	const cache = store();
	if (!cache) return null;
	try {
		const hit = await cache.match(new Request(urlFor(key)));
		if (!hit) return null;
		const entry = (await hit.json()) as Entry;
		return entry && typeof entry.cachedAt === 'number' && entry.data ? entry : null;
	} catch {
		return null;
	}
}

export async function writeSharedStats(key: string, entry: Entry): Promise<void> {
	const cache = store();
	if (!cache) return;
	try {
		await cache.put(
			new Request(urlFor(key)),
			new Response(JSON.stringify(entry), {
				headers: {
					'content-type': 'application/json',
					'cache-control': `public, max-age=${KEEP_SECONDS}`,
				},
			})
		);
	} catch {
		// A cache that will not take it costs speed, never correctness.
	}
}
