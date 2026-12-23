import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as billing from '../routes/api/billing/+server.js';
import * as webhook from '../routes/api/billing/webhook/+server.js';
import { BILLING_GONE_MESSAGE } from '../lib/server/billing-dormant.js';

describe('the old Stripe subscription routes are dormant', () => {
	for (const action of ['checkout', 'portal', 'cancel', 'reactivate']) {
		it(`POST /api/billing ${action} answers 410 with the plain message`, async () => {
			const res = await (billing.POST as any)({
				request: new Request('http://x/api/billing', {
					method: 'POST',
					body: JSON.stringify({ action, guildId: '123456789012345678' }),
				}),
			});
			expect(res.status).toBe(410);
			expect((await res.json()).error).toBe(BILLING_GONE_MESSAGE);
		});
	}

	it('the Stripe webhook answers 410 and changes nothing', async () => {
		const res = await (webhook.POST as any)({
			request: new Request('http://x', { method: 'POST' }),
		});
		expect(res.status).toBe(410);
	});

	it('the message says there are no subscriptions and billing is not on', () => {
		expect(BILLING_GONE_MESSAGE).toMatch(/no subscriptions/);
		expect(BILLING_GONE_MESSAGE).toMatch(/not switched on/);
	});

	it('keeps the Stripe helpers for later prepaid credit', () => {
		expect(existsSync('src/lib/stripe.ts')).toBe(true);
	});
});
