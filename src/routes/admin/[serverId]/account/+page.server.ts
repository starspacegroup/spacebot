import { redirect } from '@sveltejs/kit';

/**
 * The old per-server "Account" page showed plans and subscriptions. SpaceBot has no plans now;
 * usage, spend and limits live on the "Usage and billing" page.
 */
export function load({ params }: any) {
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	throw redirect(301, `/admin/${params.serverId}/billing`);
}
