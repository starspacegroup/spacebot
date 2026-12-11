/**
 * `fetch` that tries again when the answer is "busy" rather than "no".
 *
 * A dashboard panel that loads over the API used to show "could not be loaded" for a
 * moment's trouble: a rate limit, a gateway blip, a dropped connection. Those pass in a
 * second. Real answers (401, 403, 404, 500) are returned at once. Cancelling the request
 * stops the retrying.
 */
const BUSY = new Set([429, 502, 503, 504]);

export async function fetchRetry(
	input: RequestInfo | URL,
	init: RequestInit = {},
	{ retries = 2, delayMs = 500 }: { retries?: number; delayMs?: number } = {}
): Promise<Response> {
	for (let attempt = 0; ; attempt++) {
		try {
			const res = await fetch(input, init);
			if (!BUSY.has(res.status) || attempt >= retries) return res;
		} catch (error) {
			// Cancelled on purpose, or out of tries: pass it on.
			if ((error as any)?.name === 'AbortError' || attempt >= retries) throw error;
		}
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, delayMs * 2 ** attempt);
			init.signal?.addEventListener(
				'abort',
				() => {
					clearTimeout(timer);
					reject(new DOMException('Aborted', 'AbortError'));
				},
				{ once: true }
			);
		});
	}
}
