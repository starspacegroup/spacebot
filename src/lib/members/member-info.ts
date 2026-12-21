import { fetchRetry } from '$lib/fetch-retry.js';
import type { MemberCard } from '$lib/server/member-cards.js';

export type { MemberCard };

const BATCH_MS = 20;
const MAX_IDS = 100;

const known = new Map<string, Promise<MemberCard | null>>();
const waiting = new Map<string, Map<string, (card: MemberCard | null) => void>>();

async function flush(serverId: string) {
	const batch = waiting.get(serverId);
	waiting.delete(serverId);
	if (!batch) return;
	const ids = [...batch.keys()];
	for (let i = 0; i < ids.length; i += MAX_IDS) {
		const part = ids.slice(i, i + MAX_IDS);
		let members: Record<string, MemberCard> = {};
		try {
			const res = await fetchRetry(`/api/admin/${serverId}/members?ids=${part.join(',')}`);
			if (res.ok) members = (await res.json()).members ?? {};
			else part.forEach((id) => known.delete(`${serverId}:${id}`));
		} catch {
			// A failed lookup is retried the next time the name is shown.
			part.forEach((id) => known.delete(`${serverId}:${id}`));
		}
		for (const id of part) batch.get(id)?.(members[id] ?? null);
	}
}

/**
 * A member's current details in this server. Every name on a page asks separately, but
 * the asks are gathered into one request, and each member is fetched once per page load.
 */
export function memberInfo(serverId: string, id: string): Promise<MemberCard | null> {
	const key = `${serverId}:${id}`;
	const hit = known.get(key);
	if (hit) return hit;

	const promise = new Promise<MemberCard | null>((resolve) => {
		let batch = waiting.get(serverId);
		if (!batch) {
			batch = new Map();
			waiting.set(serverId, batch);
			setTimeout(() => flush(serverId), BATCH_MS);
		}
		batch.set(id, resolve);
	});
	known.set(key, promise);
	return promise;
}
