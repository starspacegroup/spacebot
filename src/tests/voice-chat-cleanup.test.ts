import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	BULK_MAX_AGE_MS,
	MAX_SINGLE_DELETES,
	bulkChunks,
	planAbsent,
	planCleanup,
	type ChatMessage,
} from '../lib/server/voice-chat-cleanup.js';

const NOW = 1_800_000_000_000;
const msg = fc.record({
	id: fc.stringMatching(/^[0-9]{18}$/),
	authorId: fc.constantFrom('a', 'b', 'c'),
	createdAt: fc.integer({ min: NOW - 40 * 86400_000, max: NOW }),
	pinned: fc.boolean(),
});
const uniq = (list: ChatMessage[]) => [...new Map(list.map((m) => [m.id, m])).values()];

describe('planCleanup', () => {
	it("takes only the leaver's unpinned messages, each once, in the right pile", () => {
		fc.assert(
			fc.property(fc.array(msg, { maxLength: 200 }), (raw) => {
				const list = uniq(raw);
				const { bulk, single } = planCleanup(list, 'a', NOW);
				const byId = new Map(list.map((m) => [m.id, m]));
				for (const id of [...bulk, ...single]) {
					const m = byId.get(id)!;
					expect(m.authorId).toBe('a');
					expect(m.pinned).toBeFalsy();
				}
				for (const id of bulk)
					expect(NOW - byId.get(id)!.createdAt).toBeLessThan(BULK_MAX_AGE_MS);
				for (const id of single)
					expect(NOW - byId.get(id)!.createdAt).toBeGreaterThanOrEqual(BULK_MAX_AGE_MS);
				expect(new Set([...bulk, ...single]).size).toBe(bulk.length + single.length);
				expect(single.length).toBeLessThanOrEqual(MAX_SINGLE_DELETES);
			})
		);
	});

	it("takes everyone's when no user is given, still sparing pins", () => {
		const list: ChatMessage[] = [
			{ id: '1', authorId: 'a', createdAt: NOW },
			{ id: '2', authorId: 'b', createdAt: NOW },
			{ id: '3', authorId: 'b', createdAt: NOW, pinned: true },
		];
		expect(planCleanup(list, null, NOW).bulk).toEqual(['1', '2']);
	});
});

describe('bulkChunks', () => {
	it('covers every id once, in chunks of 2 to 100, with a lone id sent single', () => {
		fc.assert(
			fc.property(fc.array(fc.nat(), { maxLength: 450 }), (nums) => {
				const ids = nums.map((n, i) => `${i}-${n}`);
				const { bulk, single } = bulkChunks(ids);
				expect([...bulk.flat(), ...single].sort()).toEqual([...ids].sort());
				for (const c of bulk) {
					expect(c.length).toBeGreaterThanOrEqual(2);
					expect(c.length).toBeLessThanOrEqual(100);
				}
			})
		);
	});
});

describe('planAbsent', () => {
	it('removes people who are not present and every bot message, never pins', () => {
		const list: ChatMessage[] = [
			{ id: '1', authorId: 'here', createdAt: NOW },
			{ id: '2', authorId: 'gone', createdAt: NOW },
			{ id: '3', authorId: 'bot', createdAt: NOW, bot: true },
			{ id: '4', authorId: 'gone', createdAt: NOW, pinned: true },
			{ id: '5', authorId: 'gone2', createdAt: NOW - 30 * 86400_000 },
		];
		const plan = planAbsent(list, new Set(['here']), NOW);
		expect(plan.bulk).toEqual(['2', '3']);
		expect(plan.single).toEqual(['5']);
	});
});

describe("bots' messages", () => {
	const list: ChatMessage[] = [
		{ id: '1', authorId: 'u', createdAt: NOW },
		{ id: '2', authorId: 'spacebot', createdAt: NOW, bot: true, triggeredBy: 'u' },
		{ id: '3', authorId: 'musicbot', createdAt: NOW, bot: true, triggeredBy: 'u' },
		{ id: '4', authorId: 'spacebot', createdAt: NOW, bot: true, triggeredBy: 'v' },
		{ id: '5', authorId: 'spacebot', createdAt: NOW, bot: true },
	];
	it("a leaver's cleanup takes any bot's message that person triggered, no others", () => {
		expect(planCleanup(list, 'u', NOW).bulk).toEqual(['1', '2', '3']);
	});
	it("the first sweep takes every bot message and gone people's, not a present person's", () => {
		expect(planAbsent(list, new Set(['u']), NOW).bulk).toEqual(['2', '3', '4', '5']);
		expect(planAbsent(list, new Set(), NOW).bulk).toEqual(['1', '2', '3', '4', '5']);
	});
	it('never takes a pinned bot message', () => {
		const pinned: ChatMessage = {
			id: '9',
			authorId: 'b',
			createdAt: NOW,
			bot: true,
			pinned: true,
		};
		expect(planAbsent([pinned], new Set(), NOW).bulk).toEqual([]);
	});
});
