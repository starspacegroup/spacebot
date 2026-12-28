import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	authenticateApiKey: vi.fn(),
	collectGuildCommands: vi.fn(),
}));

vi.mock('$lib/api-auth.js', () => ({
	authenticateApiKey: mocks.authenticateApiKey,
	hasScope: (auth: { scopes: string[] }, scope: string) => auth.scopes.includes(scope),
}));
vi.mock('$lib/env.js', () => ({ getEnv: () => 'bot-token' }));
vi.mock('$lib/db/logger.js', () => ({ log: { error: vi.fn() } }));
vi.mock('$lib/discord/commands.js', () => ({ collectGuildCommands: mocks.collectGuildCommands }));

import { GET } from './+server';

const GUILD = '111111';
const USER = '222222';
const call = (userId = USER) =>
	GET({
		request: new Request('https://x'),
		platform: { env: { DB: {} } },
		params: { userId },
	} as any);

const discord = (memberStatus: number, roles: string[] = []) =>
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) =>
			url.includes('/members/')
				? new Response(JSON.stringify({ roles }), { status: memberStatus })
				: new Response(
						JSON.stringify({
							owner_id: '999999',
							roles: [
								{ id: GUILD, permissions: '0' },
								{ id: '333333', permissions: String(1n << 13n) },
							],
						})
					)
		)
	);

describe('GET /api/v1/members/:userId/commands', () => {
	beforeEach(() => {
		mocks.authenticateApiKey.mockResolvedValue({
			authenticated: true,
			guildId: GUILD,
			scopes: ['members:read', 'commands:read'],
		});
		mocks.collectGuildCommands.mockResolvedValue({
			builtIn: [
				{ name: 'ping', description: 'Pong' },
				{
					name: 'purge',
					description: 'Delete',
					default_member_permissions: String(1n << 13n),
				},
			],
			custom: [],
			integration: [],
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const names = async (res: Response) =>
		((await res.json()) as { commands: { name: string }[] }).commands.map((c) => c.name);

	it('hides restricted commands from a member without the permission', async () => {
		discord(200);
		expect(await names(await call())).toEqual(['ping']);
	});

	it('shows them to a member whose role grants it', async () => {
		discord(200, ['333333']);
		expect(await names(await call())).toEqual(['ping', 'purge']);
	});

	it('marks only what @everyone cannot run as restricted', async () => {
		discord(200, ['333333']);
		const { commands } = (await (await call()).json()) as {
			commands: { name: string; restricted: boolean }[];
		};
		expect(commands.map((c) => [c.name, c.restricted])).toEqual([
			['ping', false],
			['purge', true],
		]);
	});

	it('lists the role ids Discord reports', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(fc.stringMatching(/^[1-9]\d{5,17}$/)),
				async (roles) => {
					discord(200, roles);
					expect(
						((await (await call()).json()) as { role_ids: string[] }).role_ids
					).toEqual(roles);
				}
			)
		);
	});

	it('answers member: false for somebody not in the server', async () => {
		discord(404);
		expect(await (await call()).json()).toEqual({ member: false, role_ids: [], commands: [] });
	});

	it('is an error, not a guess, when Discord fails', async () => {
		discord(500);
		expect((await call()).status).toBe(502);
	});

	it('needs both scopes and a numeric id', async () => {
		expect((await call('abc')).status).toBe(400);
		mocks.authenticateApiKey.mockResolvedValue({
			authenticated: true,
			guildId: GUILD,
			scopes: ['commands:read'],
		});
		expect((await call()).status).toBe(403);
		mocks.authenticateApiKey.mockResolvedValue({
			authenticated: true,
			guildId: GUILD,
			scopes: ['members:read'],
		});
		expect((await call()).status).toBe(403);
	});
});
