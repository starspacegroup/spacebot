import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ADMINISTRATOR } from './command-permissions.js';
import { memberGuildPermissions } from './member-permissions.js';

const role = fc.record({
	id: fc.constantFrom('g', 'a', 'b', 'c', 'd'),
	permissions: fc.bigInt({ min: 0n, max: 1n << 50n }).map(String),
});
const roles = fc.uniqueArray(role, { selector: (r) => r.id });
const held = fc.subarray(['a', 'b', 'c', 'd']);

const run = (
	memberRoles: string[],
	guildRoles: { id: string; permissions: string }[],
	owner = 'x'
) =>
	BigInt(
		memberGuildPermissions({
			guildId: 'g',
			ownerId: owner,
			userId: 'u',
			memberRoles,
			guildRoles,
		})
	);

describe('memberGuildPermissions', () => {
	it('grants exactly the bits of @everyone and the held roles', () => {
		fc.assert(
			fc.property(held, roles, (mine, all) => {
				const expected = all
					.filter((r) => r.id === 'g' || mine.includes(r.id))
					.reduce((bits, r) => bits | BigInt(r.permissions), 0n);
				expect(run(mine, all)).toBe(expected);
			})
		);
	});

	it('gives the owner administrator', () => {
		fc.assert(
			fc.property(held, roles, (mine, all) => {
				expect(run(mine, all, 'u') & ADMINISTRATOR).toBe(ADMINISTRATOR);
			})
		);
	});
});
