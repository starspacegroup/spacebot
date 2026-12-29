import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { applyIntegrationRole, parseRoleRequest } from '../lib/integrations/roles.js';
import { seedBuiltInIntegrations } from '../lib/integrations/registry.js';
import { getIntegrationBySlug, updateIntegrationManifest } from '../lib/db/integrations.js';

const GUILD = '111111111111111111';
const PEOPLE = Array.from({ length: 6 }, (_, i) => `20000000000000000${i}`);
const migrations = ['migrations/0134_integration_roles.sql'];

/** A server with one role of its own, that answers as Discord does. */
function server(members: string[]) {
	const roles = new Map<string, { body: any; holders: Set<string> }>();
	roles.set('admin', { body: { permissions: '8' }, holders: new Set() });
	const inServer = new Set(members);
	const touched: string[] = [];
	let next = 1;
	const fail = (code: number, status = 404) =>
		Object.assign(new Error(`Discord ${code}`), { status, code });
	return {
		roles,
		inServer,
		touched,
		down: false,
		client(this: any) {
			const self = this;
			const change = (userId: string, roleId: string) => {
				if (self.down) throw fail(0, 500);
				touched.push(roleId);
				const role = roles.get(roleId);
				if (!inServer.has(userId)) throw fail(10007);
				if (!role) throw fail(10011);
				return role.holders;
			};
			return {
				roles: {
					create: async (_: string, body: any) => {
						const id = `role-${next++}`;
						roles.set(id, { body, holders: new Set() });
						return { id };
					},
					delete: async (_: string, id: string) => void roles.delete(id),
				},
				members: {
					addRole: async (_: string, u: string, r: string) => void change(u, r).add(u),
					removeRole: async (_: string, u: string, r: string) =>
						void change(u, r).delete(u),
				},
			};
		},
	};
}

const ask = (db: any, s: any, body: any, integrationId = 1) =>
	applyIntegrationRole(
		{ db, discord: s.client(), integrationId, guildId: GUILD, label: 'Test' },
		parseRoleRequest({ role: { key: 'top', name: 'Top' }, ...body }) as any
	);

const some = fc.uniqueArray(fc.constantFrom(...PEOPLE));

describe('integration roles', () => {
	it('gives exactly the listed members the role, whatever happened before', async () => {
		const step = fc.record({
			mode: fc.constantFrom('add', 'members'),
			users: some,
			present: some,
			roleDeleted: fc.boolean(),
		});
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
				const db = d1(migrations);
				const s = server(PEOPLE);
				const own = () => [...s.roles].filter(([id]) => id !== 'admin');
				for (const { mode, users, present, roleDeleted } of steps) {
					// People leave and come back; leaving loses the roles.
					s.inServer.clear();
					present.forEach((p) => s.inServer.add(p));
					for (const r of s.roles.values())
						for (const h of r.holders) if (!s.inServer.has(h)) r.holders.delete(h);
					if (roleDeleted) for (const [id] of own()) s.roles.delete(id);

					const before = new Set(own()[0]?.[1].holders);
					const result = await ask(db, s, { [mode]: users });
					const want = users.filter((u) => s.inServer.has(u));
					expect(new Set(result.given)).toEqual(new Set(want));
					expect(result.given.length + result.not_members.length).toBe(users.length);

					const holders = own()[0]?.[1].holders ?? new Set();
					if (mode === 'members') expect(holders).toEqual(new Set(want));
					else expect(holders).toEqual(new Set([...before, ...want]));
				}
				expect(own().length).toBeLessThanOrEqual(1);
				expect(s.touched).not.toContain('admin');
				for (const [, r] of own()) expect(r.body.permissions).toBe('0');
			}),
			{ numRuns: 150 }
		);
	});

	it('gives one role when two requests make it at the same moment', async () => {
		const db = d1(migrations);
		const s = server(PEOPLE);
		await Promise.all(PEOPLE.slice(0, 3).map((p) => ask(db, s, { add: [p] })));
		const own = [...s.roles].filter(([id]) => id !== 'admin');
		expect(own).toHaveLength(1);
		expect(own[0][1].holders.size).toBe(3);
	});

	it('finishes the work when it is asked again after a fault', async () => {
		const db = d1(migrations);
		const s = server(PEOPLE);
		await ask(db, s, { members: PEOPLE.slice(0, 3) });
		s.down = true;
		await expect(ask(db, s, { members: PEOPLE.slice(3) })).rejects.toThrow();
		s.down = false;
		await ask(db, s, { members: PEOPLE.slice(3) });
		const [, role] = [...s.roles].find(([id]) => id !== 'admin')!;
		expect(role.holders).toEqual(new Set(PEOPLE.slice(3)));
	});

	it('keeps integrations apart, and stops at ten roles', async () => {
		const db = d1(migrations);
		const s = server(PEOPLE);
		await ask(db, s, { members: [PEOPLE[0]] }, 1);
		await ask(db, s, { members: [] }, 2);
		expect([...s.roles.values()].some((r) => r.holders.has(PEOPLE[0]))).toBe(true);
		const make = (n: number) => ask(db, s, { role: { key: `r${n}`, name: 'R' }, add: [] }, 3);
		for (let n = 0; n < 10; n++) await make(n);
		await expect(make(10)).rejects.toThrow(/at most/);
	});

	it('refuses requests that are not exactly right', () => {
		const role = { key: 'top', name: 'Top', color: 1 };
		expect(parseRoleRequest({ role, add: [PEOPLE[0], PEOPLE[0]] })).toEqual({
			role,
			mode: 'add',
			users: [PEOPLE[0]],
		});
		const bad = [
			null,
			{},
			{ role },
			{ role, add: [], members: [] },
			{ role, add: ['guest_1'] },
			{ role, add: ['../../roles/1'] },
			{ role, add: Array(26).fill(PEOPLE[0]) },
			{ role: { ...role, key: '1/2' }, add: [] },
			{ role: { ...role, name: '' }, add: [] },
			{ role: { ...role, color: -1 }, add: [] },
		];
		for (const body of bad) expect(parseRoleRequest(body)).toHaveProperty('error');
	});
});

describe('a synced manifest', () => {
	it('survives the seed of built-in integrations', async () => {
		const db = d1(
			[
				'0018_integrations',
				'0020_integration_status',
				'0021_integration_connected_at',
				'0056_integration_official_guild',
			].map((f) => `migrations/${f}.sql`)
		);
		await seedBuiltInIntegrations(db);
		const { id } = await getIntegrationBySlug(db, 'starspace-game');
		const manifest = {
			name: '*Space Game',
			slug: 'starspace-game',
			version: '2.0.0',
			commands: [{ name: 'game' }],
			webhooks: { command_handler: 'https://game.starspace.group/x' },
		};
		await updateIntegrationManifest(db, id, manifest);
		await seedBuiltInIntegrations(db);
		const after = await getIntegrationBySlug(db, 'starspace-game');
		expect(after.manifest).toEqual(manifest);
		expect(after.version).toBe('2.0.0');
	});
});
