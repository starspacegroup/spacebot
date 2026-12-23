/**
 * Former Stripe subscription webhook.
 *
 * Dormant: SpaceBot has no subscriptions, so no Stripe event changes anything here. It answers
 * 410 Gone. The verification and event helpers stay in src/lib/stripe.ts for later reuse.
 */
import { billingGone } from '$lib/server/billing-dormant.js';

/** @type {import('./$types').RequestHandler} */
export const POST = () => billingGone();
