import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { logEvent } from '../lib/db/logger.js';

function fakeDb(excluded: string | null) {
	const inserts: unknown[][] = [];
	return {
		inserts,
		prepare(sql: string) {
			let args: unknown[] = [];
			const api: any = {
				bind: (...a: unknown[]) => ((args = a), api),
				first: async () =>
					sql.includes('guild_settings') ? { excluded_categories: excluded } : null,
				run: async () => void inserts.push(args),
			};
			return api;
		},
	};
}
const ev = (category: string) => ({ guild_id: '1', event_type: 'X', event_category: category });

describe('event categories switched off in Settings', () => {
	it('records nothing for a switched-off category, and says it was skipped', async () => {
		const db = fakeDb(JSON.stringify(['voice', 'message']));
		const out: any = await logEvent(db, ev('voice'));
		expect(out).toEqual({ success: true, skipped: true });
		expect(db.inserts).toHaveLength(0);
	});

	it('still records every other category', async () => {
		const db = fakeDb(JSON.stringify(['voice']));
		const out: any = await logEvent(db, ev('member'));
		expect(out.skipped).toBeUndefined();
		expect(db.inserts).toHaveLength(1);
	});

	it('records everything when nothing is switched off, or the setting is unreadable', async () => {
		for (const raw of [null, '', '[]', 'not json', '{"voice":1}']) {
			const db = fakeDb(raw);
			await logEvent(db, ev('voice'));
			expect(db.inserts).toHaveLength(1);
		}
	});

	it('property: records an event exactly when its category is not on the list', async () => {
		const cats = ['member', 'message', 'voice', 'channel', 'role', 'guild', 'github', 'api'];
		await fc.assert(
			fc.asyncProperty(fc.subarray(cats), fc.constantFrom(...cats), async (off, cat) => {
				const db = fakeDb(JSON.stringify(off));
				await logEvent(db, ev(cat));
				expect(db.inserts.length).toBe(off.includes(cat) ? 0 : 1);
			})
		);
	});
});
