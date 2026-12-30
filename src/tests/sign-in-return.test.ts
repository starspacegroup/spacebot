import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { safeReturnPath } from '../lib/server/safe-return-path.js';
import {
	discordSignInPath,
	loginPath,
	returnTargetFor,
	signInRedirect,
} from '../lib/sign-in-return.js';

const at = (path: string) => new URL(path, 'https://spacebot.test');
const target = (path: string | null) => path && at(path).searchParams.get('return_to');
const gate = (path: string, signedIn = false, method = 'GET') =>
	signInRedirect({ method, url: at(path), signedIn });

describe('sign-in returns to the page that was asked for', () => {
	it('property: a signed-out admin or account page survives the whole trip', () => {
		const seg = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
		fc.assert(
			fc.property(
				fc.constantFrom('admin', 'account'),
				fc.array(seg, { maxLength: 5 }),
				fc.dictionary(seg, fc.string({ maxLength: 20 }), { maxKeys: 4 }),
				(root, parts, query) => {
					const search = new URLSearchParams(query).toString();
					const page = `/${[root, ...parts].join('/')}${search ? `?${search}` : ''}`;
					const login = gate(page);
					// Login page → its Discord link → what the server accepts at the callback.
					const discord = discordSignInPath(at(login!));
					expect(safeReturnPath(target(discord))).toBe(page);
				}
			),
			{ numRuns: 1000 }
		);
	});

	it('returns to the page from the report', () => {
		expect(target(gate('/admin/superadmin/integrations'))).toBe(
			'/admin/superadmin/integrations'
		);
	});

	it('leaves public pages, signed-in visitors and form posts alone', () => {
		for (const path of ['/', '/login', '/docs', '/administrator', '/accounts', '/api/x'])
			expect(gate(path)).toBeNull();
		expect(gate('/admin/1', true)).toBeNull();
		expect(gate('/admin/1', false, 'POST')).toBeNull();
	});

	it('a sign-in link comes back to its own page, or to the dashboard from home', () => {
		expect(returnTargetFor(at('/ideas?sort=new'))).toBe('/ideas?sort=new');
		expect(returnTargetFor(at('/login?return_to=%2Fideas'))).toBe('/ideas');
		expect(discordSignInPath(at('/'))).toBe('/api/auth/discord');
		expect(discordSignInPath(at('/login'))).toBe('/api/auth/discord');
	});

	it('a failed sign-in keeps the page', () => {
		const url = at(loginPath('/admin/1?tab=a', 'access_denied'));
		expect(url.searchParams.get('error')).toBe('access_denied');
		expect(returnTargetFor(url)).toBe('/admin/1?tab=a');
	});

	it.each([
		'/login',
		'/login?return_to=/login',
		'/api/auth/logout',
		'/dev-logout',
		'/a/../login',
	])('never returns to %s', (path) => expect(safeReturnPath(path)).toBe('/admin'));

	it('refuses a target too long for the cookie', () => {
		expect(safeReturnPath('/' + 'a'.repeat(1200))).toBe('/admin');
	});
});
