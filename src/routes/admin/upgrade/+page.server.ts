import { redirect } from '@sveltejs/kit';

/**
 * There is nothing to upgrade to: SpaceBot has no plans or subscriptions. Old links land on the
 * selected server's "Usage and billing" page, or the server list.
 */
export async function load({ cookies }: any) {
	const selected = cookies.get('last_viewed_guild');
	if (selected && /^\d{17,20}$/.test(selected)) throw redirect(301, `/admin/${selected}/billing`);
	throw redirect(302, '/admin');
}
