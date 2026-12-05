import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// An in-memory stand-in for the channel_renames table.
const store = new Map<string, any>();
vi.mock('../lib/db/channel-renames.js', () => ({
	getRename: async (_db: any, g: string, c: string) => store.get(`${g}/${c}`) ?? null,
	saveRename: async (_db: any, row: any) =>
		void store.set(`${row.guildId}/${row.channelId}`, { ...row }),
	deleteRename: async (_db: any, g: string, c: string) => void store.delete(`${g}/${c}`),
	listPendingRenames: async () => [...store.values()].filter((r) => r.pendingName !== null),
}));

import {
	RENAME_LIMIT,
	RENAME_WINDOW_MS,
	cleanChannelName,
	drainRenames,
	renameAllowance,
	requestRename,
} from '../lib/automation/channel-rename.js';

const G = '1';
const C = '2';

function io(initial = 'Lounge') {
	const state = { name: initial as string | null, sets: [] as string[], limited: false };
	return {
		state,
		getName: async () => state.name,
		setName: async (_c: string, n: string) => {
			if (state.limited) return { ok: false, limited: true };
			state.name = n;
			state.sets.push(n);
			return { ok: true };
		},
	};
}

beforeEach(() => store.clear());

describe('renameAllowance', () => {
	it('allows fewer than the limit inside the window and says when it opens otherwise', () => {
		expect(renameAllowance([], 1000).ok).toBe(true);
		expect(renameAllowance([900], 1000).ok).toBe(true);
		const full = renameAllowance([100, 200], 1000);
		expect(full.ok).toBe(false);
		expect(full.at).toBe(100 + RENAME_WINDOW_MS);
	});

	it('never lets more than the limit through in any window (property)', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 0, max: 5 * RENAME_WINDOW_MS }), { maxLength: 40 }),
				(asks) => {
					const applied: number[] = [];
					for (const t of [...asks].sort((a, b) => a - b)) {
						if (renameAllowance(applied, t).ok) applied.push(t);
						const inWindow = applied.filter((a) => t - a < RENAME_WINDOW_MS);
						expect(inWindow.length).toBeLessThanOrEqual(RENAME_LIMIT);
					}
				}
			)
		);
	});

	it('opens exactly when `at` says it will (property)', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 0, max: 1e7 }), {
					minLength: RENAME_LIMIT,
					maxLength: 8,
				}),
				(applied) => {
					const now = Math.max(...applied);
					const a = renameAllowance(applied, now);
					if (!a.ok) {
						expect(renameAllowance(applied, a.at).ok).toBe(true);
						expect(renameAllowance(applied, a.at - 1).ok).toBe(false);
					}
				}
			)
		);
	});
});

describe('cleanChannelName', () => {
	it('makes a one-line name of 1 to 100 characters, or nothing', () => {
		expect(cleanChannelName('  Alice\n  Jones  ')).toBe('Alice Jones');
		expect(cleanChannelName('   ')).toBeNull();
		expect(cleanChannelName(null)).toBeNull();
		fc.assert(
			fc.property(fc.string(), (s) => {
				const out = cleanChannelName(s);
				if (out !== null) {
					expect([...out].length).toBeGreaterThanOrEqual(1);
					expect([...out].length).toBeLessThanOrEqual(100);
					expect(out).not.toMatch(/[\n\r\t]/);
					expect(out).toBe(out.trim());
				}
			})
		);
	});
});

describe('requestRename', () => {
	it('renames, remembers the original, and restores it', async () => {
		const d = io('Lounge');
		const a = await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'set',
			name: "Alice's room",
			now: 1000,
		});
		expect(a.outcome).toBe('applied');
		expect(d.state.name).toBe("Alice's room");
		expect(store.get(`${G}/${C}`).originalName).toBe('Lounge');
		const b = await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'restore',
			now: 2000,
		});
		expect(b.outcome).toBe('applied');
		expect(d.state.name).toBe('Lounge');
		expect(store.has(`${G}/${C}`)).toBe(false);
	});

	it('never overwrites the remembered original with one of its own names', async () => {
		const d = io('Lounge');
		await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'set',
			name: 'A',
			now: 1,
		});
		await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'set',
			name: 'B',
			now: 2,
		});
		expect(store.get(`${G}/${C}`).originalName).toBe('Lounge');
	});

	it('sends nothing when the name is already right', async () => {
		const d = io('Lounge');
		const r = await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'set',
			name: 'Lounge',
			now: 1,
		});
		expect(r.outcome).toBe('unchanged');
		expect(d.state.sets).toHaveLength(0);
	});

	it('queues the third rename in ten minutes, keeps only the newest, and applies it when the window opens', async () => {
		const d = io('Lounge');
		const ask = (name: string, now: number) =>
			requestRename({ db: {}, io: d, guildId: G, channelId: C, mode: 'set', name, now });
		expect((await ask('one', 1000)).outcome).toBe('applied');
		expect((await ask('two', 2000)).outcome).toBe('applied');
		expect((await ask('three', 3000)).outcome).toBe('queued');
		expect((await ask('four', 4000)).outcome).toBe('queued');
		expect(d.state.sets).toEqual(['one', 'two']);
		expect(store.get(`${G}/${C}`).pendingName).toBe('four');

		const early = await drainRenames({}, () => d, 5, 5000);
		expect(early.applied).toBe(0);
		const late = await drainRenames({}, () => d, 5, 1000 + RENAME_WINDOW_MS);
		expect(late.applied).toBe(1);
		expect(d.state.name).toBe('four');
		expect(store.get(`${G}/${C}`).pendingName).toBeNull();
	});

	it('queues a restore the same way and removes the row once it lands', async () => {
		const d = io('Lounge');
		const ask = (mode: 'set' | 'restore', name: string | undefined, now: number) =>
			requestRename({ db: {}, io: d, guildId: G, channelId: C, mode, name, now });
		await ask('set', 'one', 1000);
		await ask('set', 'two', 2000);
		expect((await ask('restore', undefined, 3000)).outcome).toBe('queued');
		await drainRenames({}, () => d, 5, 1000 + RENAME_WINDOW_MS);
		expect(d.state.name).toBe('Lounge');
		expect(store.has(`${G}/${C}`)).toBe(false);
	});

	it('treats a Discord rate limit as the window being full', async () => {
		const d = io('Lounge');
		d.state.limited = true;
		const r = await requestRename({
			db: {},
			io: d,
			guildId: G,
			channelId: C,
			mode: 'set',
			name: 'x',
			now: 1000,
		});
		expect(r.outcome).toBe('queued');
		expect(renameAllowance(store.get(`${G}/${C}`).appliedLog, 1001).ok).toBe(false);
	});

	it('fails cleanly for a channel it cannot read, an empty name, and nothing to restore', async () => {
		const gone = io(null as any);
		gone.state.name = null;
		expect(
			(
				await requestRename({
					db: {},
					io: gone,
					guildId: G,
					channelId: C,
					mode: 'set',
					name: 'x',
				})
			).success
		).toBe(false);
		expect(
			(
				await requestRename({
					db: {},
					io: io(),
					guildId: G,
					channelId: C,
					mode: 'set',
					name: '  ',
				})
			).success
		).toBe(false);
		expect(
			(await requestRename({ db: {}, io: io(), guildId: G, channelId: C, mode: 'restore' }))
				.outcome
		).toBe('unchanged');
	});
});

describe('drainRenames: safety', () => {
	const queued = async () => {
		const d = io('Lounge');
		const ask = (name: string, now: number) =>
			requestRename({ db: {}, io: d, guildId: G, channelId: C, mode: 'set', name, now });
		await ask('one', 1000);
		await ask('two', 2000);
		await ask('three', 3000);
		return d;
	};

	it('keeps the row, and the original name, when the channel cannot be read this time', async () => {
		const d = await queued();
		const flaky = {
			...d,
			getName: async () => {
				throw new Error('429');
			},
		};
		const out = await drainRenames({}, () => flaky, 5, 1000 + RENAME_WINDOW_MS);
		expect(out.applied).toBe(0);
		expect(store.get(`${G}/${C}`).originalName).toBe('Lounge');
		expect(store.get(`${G}/${C}`).pendingName).toBe('three');
	});

	it('drops the row only when the channel is really gone', async () => {
		const d = await queued();
		const gone = { ...d, getName: async () => null };
		await drainRenames({}, () => gone, 5, 1000 + RENAME_WINDOW_MS);
		expect(store.has(`${G}/${C}`)).toBe(false);
	});

	it('counts attempts, not only successes, so a pass stays small', async () => {
		for (let i = 0; i < 12; i++) {
			store.set(`${G}/${i}`, {
				guildId: G,
				channelId: String(i),
				originalName: 'x',
				pendingName: 'y',
				restoring: false,
				appliedLog: [],
			});
		}
		let reads = 0;
		const failing = {
			getName: async () => {
				reads++;
				throw new Error('500');
			},
			setName: async () => ({ ok: true }),
		};
		const out = await drainRenames({}, () => failing as any, 5, Date.now());
		expect(out.tried).toBe(5);
		expect(reads).toBe(5);
	});
});
