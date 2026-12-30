import { dev } from '$app/env';
import { redirect } from '@sveltejs/kit';
import { safeReturnPath } from '$lib/server/safe-return-path.js';

/**
 * Safely get environment variable, works in both Node.js and Cloudflare Workers
 * @param {string} name - Environment variable name
 * @param {import('@sveltejs/kit').RequestEvent['platform']} platform - SvelteKit platform object
 * @returns {string|undefined}
 */
function getEnv(name, platform) {
	return (
		platform?.env?.[name] ?? (typeof process !== 'undefined' ? process.env?.[name] : undefined)
	);
}

/** @type {import('./$types').PageServerLoad} */
export async function load({ platform, url, cookies }) {
	// Already signed in (another tab, or an old link): go on to the page asked for.
	const wanted = url.searchParams.get('return_to');
	if (wanted && !url.searchParams.has('error') && cookies.get('discord_user_id')) {
		throw redirect(302, safeReturnPath(wanted));
	}

	const devAuthEnabled = dev && getEnv('DEV_AUTH_BYPASS', platform) === 'true';

	return {
		devAuthEnabled,
	};
}
