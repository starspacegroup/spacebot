/**
 * Names and nicknames are per server. The lookup behind every member name on the dashboard
 * answers only managers of that server, and reads only that server's rows.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const refuse = vi.fn();
vi.mock('$lib/server/guild-admin-access.js', () => ({
	refuseUnlessGuildAdmin: (...a: any[]) => refuse(...a),
}));

import { GET } from '../routes/api/admin/[serverId]/members/+server.js';

const A = '100000000000000001';
const B = '100000000000000002';
const U = '200000000000000001';

function platform() {
	const binds: any[][] = [];
	const rows: Record<string, any> = {
		[A]: { user_id: U, username: 'user', global_name: 'Global', nickname: 'Nick in A' },
		[B]: { user_id: U, username: 'user', global_name: 'Global', nickname: 'Secret nick in B' },
	};
	return {
		binds,
		env: {
			DB: {
				prepare: (sql: string) => ({
					bind: (...args: any[]) => {
						binds.push(args);
						return {
							all: async () => ({
								results: /guild_members_cache/.test(sql)
									? [rows[args[0]]].filter(Boolean)
									: [],
							}),
							first: async () => null,
						};
					},
				}),
			},
		},
	};
}

const call = (serverId: string, p: any) =>
	GET({
		params: { serverId },
		cookies: {} as any,
		platform: p,
		url: new URL(`http://x/api/admin/${serverId}/members?ids=${U}`),
	} as any);

beforeEach(() => refuse.mockReset());

describe('/api/admin/[serverId]/members', () => {
	it('answers nobody who does not manage that server', async () => {
		refuse.mockResolvedValue({ status: 403, error: 'Forbidden' });
		const p = platform();
		const res = await call(B, p);
		expect(res.status).toBe(403);
		expect(p.binds).toEqual([]);
		expect(refuse).toHaveBeenCalledWith(B, expect.anything(), p);
	});

	it('gives the nickname from the server asked about, never another one', async () => {
		refuse.mockResolvedValue(null);
		const p = platform();
		const body = await (await call(A, p)).json();
		expect(body.members[U].name).toBe('Nick in A');
		expect(JSON.stringify(body)).not.toContain('Secret nick in B');
		for (const args of p.binds) expect(args).not.toContain(B);
	});

	it('is checked against the server in the URL, so a manager of A cannot ask for B', async () => {
		refuse.mockImplementation(async (id: string) =>
			id === A ? null : { status: 403, error: 'Forbidden' }
		);
		expect((await call(A, platform())).status).toBe(200);
		expect((await call(B, platform())).status).toBe(403);
	});
});
