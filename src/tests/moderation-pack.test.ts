import { describe, expect, it } from 'vitest';
import { MODERATION_PACK, installModerationPack } from '../lib/discord/moderation-pack.js';
import { resolveNumberValue, resolveTargetUser } from '../lib/automation/engine.js';

function fakeDb(taken: string[] = []) {
	const inserted: any[][] = [];
	return {
		inserted,
		prepare: (sql: string) => ({
			bind: (...args: any[]) => ({
				first: async () => {
					if (sql.includes('source_template_key = ?')) {
						return taken.includes(args[1]) ? { 1: 1 } : null;
					}
					return null;
				},
				run: async () => {
					inserted.push(args);
					return { meta: { last_row_id: inserted.length } };
				},
			}),
		}),
	};
}

describe('moderation pack', () => {
	it('defines valid Discord commands, each needing a permission', () => {
		for (const def of MODERATION_PACK) {
			expect(def.name).toMatch(/^[\w-]{1,32}$/);
			expect(def.description.length).toBeLessThanOrEqual(100);
			expect(def.default_member_permissions).toBeTruthy();
			// Required options come before optional ones, as Discord insists.
			const flags = def.options.map((o: any) => Boolean(o.required));
			expect(flags).toEqual([...flags].sort((a, b) => Number(b) - Number(a)));
		}
	});

	it('points every action at the user option and resolves it', () => {
		for (const def of MODERATION_PACK) {
			const id = '400000000000000001';
			expect(resolveTargetUser(def.action_config, { options: { user: id } })).toBe(id);
		}
	});

	it('reads timeout minutes from the option, and untimeout is zero', () => {
		const timeout = MODERATION_PACK.find((d) => d.key === 'timeout')!;
		const untimeout = MODERATION_PACK.find((d) => d.key === 'untimeout')!;
		expect(
			resolveNumberValue(timeout.action_config.duration_minutes, { options: { minutes: 15 } })
		).toBe(15);
		expect(resolveNumberValue(untimeout.action_config.duration_minutes, {}, 60)).toBe(0);
	});

	it('adds them switched off, and adding twice adds nothing new', async () => {
		const db = fakeDb();
		const first = await installModerationPack(db, '100000000000000001', '1');
		expect(first.added).toEqual(['warn', 'kick', 'ban', 'unban', 'timeout', 'untimeout']);
		// enabled is the fourth bound value
		for (const args of db.inserted) expect(args[3]).toBe(0);

		const again = fakeDb(MODERATION_PACK.map((d) => `moderation:${d.key}`));
		const second = await installModerationPack(again, '100000000000000001', '1');
		expect(second.added).toEqual([]);
		expect(again.inserted).toEqual([]);
	});
});
