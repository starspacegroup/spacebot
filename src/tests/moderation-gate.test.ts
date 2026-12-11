import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	mayModerate,
	permissionsOf,
	topPosition,
	REQUIRED_PERMISSION,
	type GateAction,
	type GateRole,
} from '../lib/server/moderation-gate.js';

const GUILD = '100000000000000001';
const OWNER = '100000000000000002';
const ME = '100000000000000003';
const THEM = '100000000000000004';
const ACTIONS = Object.keys(REQUIRED_PERMISSION) as GateAction[];

const roles = (modPerm: bigint): GateRole[] => [
	{ id: GUILD, permissions: '0', position: 0 },
	{ id: 'mod', permissions: String(modPerm), position: 5 },
	{ id: 'low', permissions: '0', position: 2 },
	{ id: 'high', permissions: '0', position: 9 },
];

const base = (over: Partial<Parameters<typeof mayModerate>[0]> = {}) => ({
	action: 'kick' as GateAction,
	bypass: false,
	moderatorId: ME,
	targetId: THEM,
	ownerId: OWNER,
	guildId: GUILD,
	roles: roles(REQUIRED_PERMISSION.kick),
	moderatorRoleIds: ['mod'],
	targetRoleIds: ['low'],
	...over,
});

describe('mayModerate', () => {
	it('allows a moderator with the permission over a lower-ranked member', () => {
		for (const action of ACTIONS) {
			expect(
				mayModerate(base({ action, roles: roles(REQUIRED_PERMISSION[action]) })).ok
			).toBe(true);
		}
	});

	it('refuses a moderator without the matching permission', () => {
		for (const action of ACTIONS) {
			const other = ACTIONS.find(
				(a) => REQUIRED_PERMISSION[a] !== REQUIRED_PERMISSION[action]
			)!;
			expect(mayModerate(base({ action, roles: roles(REQUIRED_PERMISSION[other]) })).ok).toBe(
				false
			);
		}
	});

	it('refuses someone at the same rank or above, and the server owner', () => {
		expect(mayModerate(base({ targetRoleIds: ['mod'] })).ok).toBe(false);
		expect(mayModerate(base({ targetRoleIds: ['high'] })).ok).toBe(false);
		expect(mayModerate(base({ targetId: OWNER, targetRoleIds: [] })).ok).toBe(false);
		expect(mayModerate(base({ targetId: OWNER, bypass: true, targetRoleIds: [] })).ok).toBe(
			false
		);
	});

	it('lets the owner act on anyone but themselves-as-target, and Administrator count as all', () => {
		expect(
			mayModerate(base({ moderatorId: OWNER, moderatorRoleIds: [], targetRoleIds: ['high'] }))
				.ok
		).toBe(true);
		expect(mayModerate(base({ roles: roles(8n), targetRoleIds: ['low'] })).ok).toBe(true);
	});

	it('lets a platform superadmin act on anyone but the owner', () => {
		expect(
			mayModerate(base({ bypass: true, roles: roles(0n), targetRoleIds: ['high'] })).ok
		).toBe(true);
	});

	it('lifts a ban without needing rank over someone who is not in the server', () => {
		expect(
			mayModerate(
				base({
					action: 'unban',
					roles: roles(REQUIRED_PERMISSION.unban),
					targetRoleIds: null,
				})
			).ok
		).toBe(true);
		expect(
			mayModerate(base({ action: 'unban', roles: roles(0n), targetRoleIds: null })).ok
		).toBe(false);
	});

	it('property: nobody outranked or equal is ever allowed, whatever the roles are', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 20 }),
				fc.integer({ min: 0, max: 20 }),
				fc.constantFrom(...ACTIONS.filter((a) => a !== 'unban')),
				(modPos, targetPos, action) => {
					const r: GateRole[] = [
						{ id: GUILD, permissions: '0', position: 0 },
						{
							id: 'm',
							permissions: String(REQUIRED_PERMISSION[action]),
							position: modPos,
						},
						{ id: 't', permissions: '0', position: targetPos },
					];
					const ok = mayModerate(
						base({ action, roles: r, moderatorRoleIds: ['m'], targetRoleIds: ['t'] })
					).ok;
					expect(ok).toBe(modPos > targetPos);
				}
			)
		);
	});
});

describe('permissionsOf and topPosition', () => {
	it('adds up role permissions, with @everyone included', () => {
		const r: GateRole[] = [
			{ id: GUILD, permissions: '2', position: 0 },
			{ id: 'a', permissions: '4', position: 1 },
		];
		expect(permissionsOf(ME, OWNER, GUILD, r, ['a'])).toBe(6n);
		expect(permissionsOf(OWNER, OWNER, GUILD, r, [])).toBe(~0n);
	});

	it('treats a malformed permission as none, and no roles as position 0', () => {
		const r: GateRole[] = [{ id: 'a', permissions: 'nope', position: 3 }];
		expect(permissionsOf(ME, OWNER, GUILD, r, ['a'])).toBe(0n);
		expect(topPosition(r, [])).toBe(0);
		expect(topPosition(r, ['a'])).toBe(3);
	});
});
