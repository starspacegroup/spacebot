import { describe, expect, it, vi } from 'vitest';
import { executeAction } from '../lib/automation/engine.js';

const GUILD = '100000000000000001';
const ME = '100000000000000003';
const THEM = '100000000000000004';
const OWNER = '100000000000000002';

function client(targetRoles: string[]) {
	const kick = vi.fn(async () => {});
	const ban = vi.fn(async () => {});
	const unban = vi.fn(async () => {});
	return {
		kick,
		ban,
		unban,
		discord: {
			members: {
				fetch: async (_g: string, id: string) => ({
					roles: id === THEM ? targetRoles : [],
				}),
			},
			guilds: {
				fetch: async () => ({
					owner_id: OWNER,
					roles: [
						{ id: 'low', permissions: '0', position: 2 },
						{ id: 'mod', permissions: '0', position: 5 },
						{ id: 'high', permissions: '0', position: 9 },
					],
					members: {
						fetch: async () => ({ kick }),
						ban,
						unban,
					},
				}),
			},
		},
	};
}

// A slash command: the event carries the interaction token and the invoker's roles.
const commandEvent = (over: any = {}) => ({
	guild_id: GUILD,
	actor_id: ME,
	actor_name: 'mod',
	options: { user: THEM },
	member_role_ids: ['mod'],
	interaction_token: 'tok',
	...over,
});
const run = (type: string, config: any, event: any, discord: any, db: any = null) =>
	executeAction(
		{ name: 'x', action_type: type, action_config: config },
		event,
		{ option: {} },
		discord,
		db
	);

describe('moderation from a slash command checks rank', () => {
	it('kicks someone below the invoker', async () => {
		const c = client(['low']);
		const r = await run(
			'KICK_MEMBER',
			{ target_user: 'option:user' },
			commandEvent(),
			c.discord
		);
		expect(r.success).toBe(true);
		expect(c.kick).toHaveBeenCalled();
	});

	it('refuses someone at or above the invoker, and the owner, for every action', async () => {
		for (const [type, extra] of [
			['KICK_MEMBER', {}],
			['BAN_MEMBER', {}],
			['TIMEOUT_MEMBER', { duration_minutes: 5 }],
		] as const) {
			const c = client(['high']);
			const r = await run(
				type,
				{ target_user: 'option:user', ...extra },
				commandEvent(),
				c.discord
			);
			expect(r.success).toBe(false);
			expect(c.kick).not.toHaveBeenCalled();
			expect(c.ban).not.toHaveBeenCalled();
		}
		const c = client([]);
		const r = await run(
			'BAN_MEMBER',
			{ target_user: 'option:user' },
			commandEvent({ options: { user: OWNER } }),
			c.discord
		);
		expect(r.success).toBe(false);
		expect(c.ban).not.toHaveBeenCalled();
	});

	it('does not guess when Discord cannot say who outranks whom', async () => {
		const c = client(['low']);
		c.discord.guilds.fetch = async () => {
			throw new Error('down');
		};
		const r = await run(
			'KICK_MEMBER',
			{ target_user: 'option:user' },
			commandEvent(),
			c.discord
		);
		expect(r.success).toBe(false);
		expect(c.kick).not.toHaveBeenCalled();
	});

	it('does not check an automation, which acts on whoever triggered it', async () => {
		const c = client(['high']);
		const r = await run(
			'KICK_MEMBER',
			{ target_user: 'actor' },
			{ guild_id: GUILD, actor_id: THEM },
			c.discord
		);
		expect(r.success).toBe(true);
	});

	it('lifts a ban', async () => {
		const c = client([]);
		const r = await run(
			'UNBAN_MEMBER',
			{ target_user: 'option:user' },
			commandEvent(),
			c.discord
		);
		expect(r.success).toBe(true);
		expect(c.unban).toHaveBeenCalledWith(THEM, expect.anything());
	});
});

describe('WARN_MEMBER', () => {
	it('records the warning against the member, by the invoker', async () => {
		const run1 = vi.fn(async () => ({ meta: { last_row_id: 7 } }));
		const bind = vi.fn(() => ({ run: run1 }));
		const db = { prepare: () => ({ bind }) };
		const c = client(['low']);
		const r = await run(
			'WARN_MEMBER',
			{ target_user: 'option:user', reason: 'spam' },
			commandEvent(),
			c.discord,
			db
		);
		expect(r.success).toBe(true);
		expect(bind).toHaveBeenCalledWith(GUILD, THEM, ME, 'mod', 'spam', 'command');
	});

	it('needs a reason, and respects rank', async () => {
		const db = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) };
		const c = client(['low']);
		expect(
			(
				await run(
					'WARN_MEMBER',
					{ target_user: 'option:user', reason: '' },
					commandEvent(),
					c.discord,
					db
				)
			).success
		).toBe(false);
		const high = client(['high']);
		expect(
			(
				await run(
					'WARN_MEMBER',
					{ target_user: 'option:user', reason: 'x' },
					commandEvent(),
					high.discord,
					db
				)
			).success
		).toBe(false);
	});
});
