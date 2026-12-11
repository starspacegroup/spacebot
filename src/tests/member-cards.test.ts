import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { buildCard, currentAvatar } from '../lib/server/member-cards.js';

const roles = new Map<string, any>([
	['1', { name: '@everyone', position: 0, color: 0 }],
	['2', { name: 'Mod', position: 5, color: 0xff0000 }],
	['3', { name: 'Regular', position: 2, color: 0 }],
]);

describe('currentAvatar', () => {
	it('prefers the server picture, then their own, then none', () => {
		expect(currentAvatar('10', '20', { guild_avatar: 'abc', avatar: 'zzz' })).toBe(
			'https://cdn.discordapp.com/guilds/10/users/20/avatars/abc.png?size=128'
		);
		expect(currentAvatar('10', '20', { guild_avatar: 'a_abc' })).toContain('abc.gif');
		expect(currentAvatar('10', '20', { avatar: 'zzz' })).toBe('zzz');
		expect(currentAvatar('10', '20', undefined)).toBeNull();
	});
});

describe('buildCard', () => {
	it('knows nothing about someone the cache lacks', () => {
		expect(buildCard('9', undefined, roles)).toBeNull();
	});

	it('lists roles highest first, without @everyone, with colours', () => {
		const card = buildCard(
			'9',
			{ username: 'u', roles: JSON.stringify(['1', '3', '2']) },
			roles
		);
		expect(card?.roles).toEqual([
			{ name: 'Mod', color: '#ff0000' },
			{ name: 'Regular', color: null },
		]);
	});

	it('survives a broken roles value', () => {
		expect(buildCard('9', { username: 'u', roles: '{oops' }, roles)?.roles).toEqual([]);
	});

	it('names a member by nickname, then global name, then username', () => {
		fc.assert(
			fc.property(
				fc.option(fc.string({ minLength: 1 }), { nil: null }),
				fc.option(fc.string({ minLength: 1 }), { nil: null }),
				fc.string({ minLength: 1 }),
				(nickname, global_name, username) => {
					const card = buildCard('9', { nickname, global_name, username }, roles);
					expect(card?.name).toBe(nickname || global_name || username);
				}
			)
		);
	});
});

vi.mock('../lib/server/guild-admin-access.js', () => ({
	refuseUnlessGuildAdmin: async (_s: string, cookies: any) =>
		cookies.get('discord_user_id') ? null : { status: 401, error: 'Unauthorized' },
}));

describe('GET members', () => {
	const rows = [
		{ user_id: '400000000000000001', username: 'riker', nickname: 'Number One', roles: '[]' },
	];
	const db = {
		prepare: (sql: string) => ({
			bind: () => ({
				all: async () => ({ results: sql.includes('guild_members_cache') ? rows : [] }),
			}),
		}),
	};
	const call = async (serverId: string, ids: string, user: string | null = '1') => {
		const { GET } = await import('../routes/api/admin/[serverId]/members/+server.js');
		return (GET as any)({
			params: { serverId },
			cookies: { get: (k: string) => (k === 'discord_user_id' ? (user ?? undefined) : 't') },
			platform: { env: { DB: db } },
			url: new URL(`http://x/api?ids=${ids}`),
		});
	};

	it('returns current names by id and skips bad ids', async () => {
		const res = await call('100000000000000001', '400000000000000001,nope,400000000000000002');
		const body = await res.json();
		expect(Object.keys(body.members)).toEqual(['400000000000000001']);
		expect(body.members['400000000000000001'].name).toBe('Number One');
	});

	it('refuses a bad server id and a signed-out caller', async () => {
		expect((await call('nope', '')).status).toBe(400);
		expect((await call('100000000000000001', '400000000000000001', null)).status).toBe(401);
	});
});
