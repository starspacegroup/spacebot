/**
 * Where a visitor lands after signing in: the page they asked for.
 *
 * Every link or redirect to sign-in is built here so none of them drops the
 * address. These only carry it; `safeReturnPath` checks it on the server, at
 * the OAuth start and again at the callback.
 */

type PageUrl = {
	pathname: string;
	search: string;
	searchParams: { get(name: string): string | null };
};

/** The sign-in page, set to come back to `returnTo`. */
export function loginPath(returnTo?: string | null, error?: string | null): string {
	const params = new URLSearchParams();
	if (error) params.set('error', error);
	if (returnTo) params.set('return_to', returnTo);
	const query = params.toString();
	return query ? `/login?${query}` : '/login';
}

/**
 * The page a sign-in link on `url` should come back to. Null means "the
 * dashboard": the home page has no reason to be returned to, and the sign-in
 * page passes on the target it was given.
 */
export function returnTargetFor(url: PageUrl): string | null {
	if (url.pathname === '/') return null;
	if (url.pathname === '/login') return url.searchParams.get('return_to');
	return url.pathname + url.search;
}

/** Straight to Discord, coming back to the page the link is on. */
export function discordSignInPath(url: PageUrl): string {
	const target = returnTargetFor(url);
	return target
		? `/api/auth/discord?return_to=${encodeURIComponent(target)}`
		: '/api/auth/discord';
}

/**
 * The sign-in redirect for a signed-out request, or null to carry on.
 * The dashboard and account pages have nothing to show without a session.
 */
export function signInRedirect(request: {
	method: string;
	url: PageUrl;
	signedIn: boolean;
}): string | null {
	if (request.signedIn || request.method !== 'GET') return null;
	if (!/^\/(admin|account)(\/|$)/.test(request.url.pathname)) return null;
	return loginPath(request.url.pathname + request.url.search);
}
