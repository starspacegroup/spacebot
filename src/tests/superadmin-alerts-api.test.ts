import { describe, expect, it, vi } from 'vitest';

const notifyServerJoined = vi.fn(async () => ({ success: true }));
const notifyServerLeft = vi.fn(async () => ({ success: true }));
vi.mock('$lib/server/superadmin-notifications.js', () => ({
	notifyServerJoined: (...a: unknown[]) => notifyServerJoined(...(a as [])),
	notifyServerLeft: (...a: unknown[]) => notifyServerLeft(...(a as [])),
}));

import { POST } from '../routes/api/superadmin/alerts/notify/+server.js';

function call(body: unknown, auth = 'Bot tok') {
	return POST({
		request: new Request('http://x/', {
			method: 'POST',
			body: typeof body === 'string' ? body : JSON.stringify(body),
			headers: { Authorization: auth, 'content-type': 'application/json' },
		}),
		platform: { env: { DISCORD_BOT_TOKEN: 'tok' } },
	} as any);
}

const guild = { id: '123456789012345678', name: 'Space', memberCount: 4 };

describe('POST /api/superadmin/alerts/notify', () => {
	it('refuses anyone but the bot', async () => {
		expect((await call({ category: 'server_joined', guild }, 'Bot nope')).status).toBe(401);
		expect(notifyServerJoined).not.toHaveBeenCalled();
	});

	it('raises the server alerts the gateway may raise', async () => {
		expect((await call({ category: 'server_joined', guild })).status).toBe(200);
		expect((await call({ category: 'server_left', guild })).status).toBe(200);
		expect(notifyServerJoined).toHaveBeenCalledOnce();
		expect(notifyServerLeft).toHaveBeenCalledOnce();
	});

	it('does not let the gateway raise any other alert', async () => {
		expect((await call({ category: 'user_signin', guild })).status).toBe(400);
		expect((await call({ category: 'constructor', guild })).status).toBe(400);
	});

	it('rejects a bad body or guild id', async () => {
		expect((await call('nope')).status).toBe(400);
		expect((await call('[]')).status).toBe(400);
		expect((await call({ category: 'server_joined', guild: { id: 'x' } })).status).toBe(400);
	});
});
