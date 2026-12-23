import { describe, expect, it, vi, afterEach } from 'vitest';
import { fetchRetry } from '../lib/fetch-retry.js';

afterEach(() => vi.unstubAllGlobals());
const fast = { delayMs: 1 };

describe('fetchRetry', () => {
	it('retries busy answers and returns the good one', async () => {
		const f = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 503 }))
			.mockResolvedValueOnce(new Response('', { status: 429 }))
			.mockResolvedValueOnce(new Response('ok'));
		vi.stubGlobal('fetch', f);
		expect(await (await fetchRetry('/x', {}, fast)).text()).toBe('ok');
		expect(f).toHaveBeenCalledTimes(3);
	});

	it('retries a dropped connection', async () => {
		const f = vi
			.fn()
			.mockRejectedValueOnce(new TypeError('fail'))
			.mockResolvedValueOnce(new Response('ok'));
		vi.stubGlobal('fetch', f);
		expect((await fetchRetry('/x', {}, fast)).ok).toBe(true);
	});

	it('gives the last answer once out of tries', async () => {
		const f = vi.fn(async () => new Response('', { status: 503 }));
		vi.stubGlobal('fetch', f);
		expect((await fetchRetry('/x', {}, fast)).status).toBe(503);
		expect(f).toHaveBeenCalledTimes(3);
	});

	it('does not retry real answers', async () => {
		for (const status of [401, 403, 404, 500]) {
			const f = vi.fn(async () => new Response('', { status }));
			vi.stubGlobal('fetch', f);
			expect((await fetchRetry('/x', {}, fast)).status).toBe(status);
			expect(f).toHaveBeenCalledTimes(1);
		}
	});

	it('stops at once when cancelled', async () => {
		const c = new AbortController();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('', { status: 503 }))
		);
		const p = fetchRetry('/x', { signal: c.signal }, { delayMs: 10_000 });
		await new Promise((r) => setTimeout(r, 5));
		c.abort();
		await expect(p).rejects.toMatchObject({ name: 'AbortError' });
	});
});
