/**
 * Former Stripe subscription API (checkout, portal, cancel, reactivate).
 *
 * Dormant: SpaceBot has no subscriptions. Every request answers 410 Gone. The Stripe helpers in
 * src/lib/stripe.ts are kept for a later prepaid-credit flow; see planning/PRICING.md.
 */
import { billingGone } from '$lib/server/billing-dormant.js';

/** @type {import('./$types').RequestHandler} */
export const POST = () => billingGone();
export const GET = () => billingGone();
