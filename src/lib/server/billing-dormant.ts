import { json } from '@sveltejs/kit';

/**
 * SpaceBot has no subscriptions (planning/DECISIONS.md, 2026-12-13). The old Stripe subscription
 * routes answer 410 Gone with this message. src/lib/stripe.ts stays for later prepaid credit.
 */
export const BILLING_GONE_MESSAGE =
	'SpaceBot has no subscriptions; billing is by usage and is not switched on yet.';

export function billingGone() {
	return json({ error: BILLING_GONE_MESSAGE, code: 'billing_not_enabled' }, { status: 410 });
}
