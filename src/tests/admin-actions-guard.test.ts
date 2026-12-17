/**
 * Form actions are separately addressable POSTs: a page's load check does not cover them.
 * `authorizePageMutation` (src/lib/server/action-guard.ts, run from hooks.server.ts) is what
 * does, for every non-GET request under /admin.
 *
 * This walks every page that has actions and checks that guard refuses a signed-in stranger at
 * that page's path. It would catch an actions page added somewhere the guard does not look.
 * Pages outside /admin are not covered by the hook, so each one is listed here with the reason
 * it is safe, and a new one fails this test until someone reads it.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { authorizePageMutation } from '../lib/server/action-guard.js';

const GUILD = '100000000000000001';
const STRANGER = '100000000000000777';

/** Action pages outside /admin, and why each checks for itself. */
const OUTSIDE_ADMIN: Record<string, string> = {
	'connect/+page.server.ts': 'approve re-checks full admin of the chosen server with Discord',
	'sign/[guildId]/[releaseId]/+page.server.ts':
		'a member signs for themselves: the action needs a signed-in account and reads their roles from Discord',
	'ideas/+page.server.ts': 'the public idea box: any signed-in member may post, rate limited',
	'contract/[token]/+page.server.ts':
		'a signer signs with their secret link (256 random bits, only its hash is stored); a login-bound signer must also be that Discord account',
	'verify/+page.server.ts':
		'the hash form only redirects to /verify/<hash>: it reads and changes nothing',
};

beforeEach(() => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: any) => {
			const url = String(input?.url ?? input);
			// The stranger belongs to no server.
			if (/\/users\/@me\/guilds/.test(url)) return Response.json([]);
			return Response.json({});
		})
	);
});

const sources = import.meta.glob('../routes/**/+page.server.ts', {
	query: '?raw',
	import: 'default',
	eager: true,
}) as Record<string, string>;

const actionPages = Object.entries(sources)
	.filter(([, src]) => /export const actions\b/.test(src))
	.map(([file]) => file.replace('../routes/', ''));

let calls = 0;
const stranger = () => {
	const jar = new Map([
		['discord_user_id', STRANGER],
		// A fresh token each time: the guild lookup is cached per token.
		['discord_access_token', `token-${++calls}`],
	]);
	return {
		get: (k: string) => jar.get(k),
		set: (k: string, v: string) => void jar.set(k, v),
		delete: (k: string) => void jar.delete(k),
	} as any;
};
const platform = {
	env: {
		ADMIN_USER_IDS: '',
		DB: {
			prepare: () => {
				const s: any = {
					bind: () => s,
					first: async () => null,
					all: async () => ({ results: [] }),
				};
				return s;
			},
		},
	},
};

const pathOf = (file: string) =>
	'/' +
	file
		.replace(/\/\+page\.server\.ts$/, '')
		.replace(/\[serverId\]/g, GUILD)
		.replace(/\[[^\]]+\]/g, '1');

describe('every admin page with actions is behind the action guard', () => {
	it('finds the pages', () => {
		expect(actionPages.filter((f) => f.startsWith('admin/')).length).toBeGreaterThan(20);
	});

	// /admin itself lets any signed-in person through the hook; its actions check superadmin.
	const ROOT = 'admin/+page.server.ts';

	for (const file of actionPages.filter((f) => f.startsWith('admin/') && f !== ROOT)) {
		it(`refuses a signed-in stranger: ${file}`, async () => {
			const denied = await authorizePageMutation({
				method: 'POST',
				pathname: pathOf(file),
				userId: STRANGER,
				cookies: stranger(),
				platform,
			});
			expect(denied?.status, pathOf(file)).toBeGreaterThanOrEqual(401);
		});

		it(`refuses someone not signed in: ${file}`, async () => {
			const denied = await authorizePageMutation({
				method: 'POST',
				pathname: pathOf(file),
				userId: null,
				cookies: stranger(),
				platform,
			});
			expect(denied?.status).toBe(401);
		});
	}
});

describe('the /admin page, whose hook check only needs a sign-in', () => {
	it('refuses its server-wide actions to anyone who is not a superadmin', async () => {
		const { actions } = await import('../routes/admin/+page.server.js');
		for (const name of ['refreshCommands', 'clearCache', 'restartBot']) {
			const r: any = await (actions as any)[name]({ cookies: stranger(), platform });
			expect(r?.status, name).toBe(403);
		}
	});
});

describe('action pages outside /admin are known', () => {
	it('lists exactly the reviewed ones', () => {
		const outside = actionPages.filter((f) => !f.startsWith('admin/')).sort();
		expect(outside).toEqual(Object.keys(OUTSIDE_ADMIN).sort());
	});
});
