import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	attributeReason,
	dropGatewayDuplicate,
	findDashboardEntry,
} from '../lib/server/moderation-log.js';

function recordingDb(firstRow: any = null) {
	const calls: { sql: string; args: any[] }[] = [];
	return {
		calls,
		prepare: (sql: string) => ({
			bind: (...args: any[]) => ({
				first: async () => {
					calls.push({ sql, args });
					return firstRow;
				},
				run: async () => {
					calls.push({ sql, args });
					return {};
				},
			}),
		}),
	};
}

describe('attributeReason', () => {
	it('puts who asked after the reason', () => {
		expect(attributeReason('spam', 'Riker')).toBe('spam (by Riker via the SpaceBot dashboard)');
		expect(attributeReason('', 'Riker')).toBe('(by Riker via the SpaceBot dashboard)');
		expect(attributeReason('', null)).toBe('(via the SpaceBot dashboard)');
	});

	it('property: fits Discord’s 512 characters and always keeps the attribution', () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 2000 }),
				fc.string({ minLength: 1, maxLength: 40 }),
				(reason, name) => {
					const out = attributeReason(reason, name);
					expect(out.length).toBeLessThanOrEqual(512);
					expect(out.endsWith(`(by ${name} via the SpaceBot dashboard)`)).toBe(true);
				}
			)
		);
	});
});

describe('one log entry per ban', () => {
	const ev = { guild_id: 'g', event_type: 'MEMBER_BAN', target_id: 't' };

	it('finds the dashboard entry for a ban or unban, and nothing else', async () => {
		const db = recordingDb({ actor_id: '9', actor_name: 'Riker' });
		expect(await findDashboardEntry(db, ev)).toEqual({ actor_id: '9', actor_name: 'Riker' });
		expect(db.calls[0].args).toEqual([
			'g',
			'MEMBER_BAN',
			't',
			'%"source":"dashboard"%',
			'-2 minutes',
		]);

		const other = recordingDb({ actor_id: '9', actor_name: 'x' });
		// A kick has no gateway entry, so there is nothing to match; the database is not asked.
		expect(await findDashboardEntry(other, { ...ev, event_type: 'MEMBER_KICK' })).toBeNull();
		expect(await findDashboardEntry(other, { ...ev, target_id: null })).toBeNull();
		expect(other.calls).toEqual([]);
	});

	it('says no when the database fails', async () => {
		const broken = {
			prepare: () => {
				throw new Error('down');
			},
		};
		expect(await findDashboardEntry(broken, ev)).toBeNull();
	});

	it('removes only the bot’s own copy', async () => {
		const db = recordingDb();
		await dropGatewayDuplicate(db, 'g', 'MEMBER_BAN', 't', 'botid');
		expect(db.calls[0].sql).toMatch(/COALESCE\(actor_is_bot, 0\) = 1/);
		expect(db.calls[0].sql).toMatch(/details NOT LIKE/);
		expect(db.calls[0].args).toEqual([
			'g',
			'MEMBER_BAN',
			't',
			'-2 minutes',
			'botid',
			'botid',
			'%"source":"dashboard"%',
		]);

		const none = recordingDb();
		await dropGatewayDuplicate(none, 'g', 'MEMBER_KICK', 't', 'botid');
		expect(none.calls).toEqual([]);
	});
});
