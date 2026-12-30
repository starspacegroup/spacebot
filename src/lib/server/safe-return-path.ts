/**
 * Post-login redirect targets (security review 2026-10-20, #17).
 *
 * `return_to` travels through a cookie the client controls, so it is validated
 * where it is used: only a root-relative path on this app survives. Absolute,
 * scheme-relative (`//`), backslash and control-character forms fall back. So do
 * the sign-in and sign-out routes, which would loop or sign the user out again,
 * and anything too long for the cookie.
 */
const MAX_LENGTH = 1200;
const AUTH_ROUTE = /^\/(login|dev-login|dev-logout|api\/auth)(\/|$)/i;

export function safeReturnPath(value: unknown, fallback = '/admin'): string {
	if (typeof value !== 'string' || !value.startsWith('/')) return fallback;
	if (value.length > MAX_LENGTH) return fallback;
	if (value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
	try {
		const parsed = new URL(value, 'http://spacebot.invalid');
		if (parsed.origin !== 'http://spacebot.invalid') return fallback;
		// Check the RESULT too (backport B1, Arizona 2ddf6bb): dot segments are
		// removed while resolving, so `/.//evil.example` or `/a/..//evil.example`
		// come out as `//evil.example`, which a browser reads as another host.
		const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
		if (path.startsWith('//')) return fallback;
		return AUTH_ROUTE.test(parsed.pathname) ? fallback : path;
	} catch {
		return fallback;
	}
}
