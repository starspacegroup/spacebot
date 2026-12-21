import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { en } from '../lib/i18n/en.js';
import { es } from '../lib/i18n/es.js';

/**
 * SpaceBot has no plans and nothing charges yet (planning/PRICING.md). The public pricing copy,
 * the usage page and the docs must not sell a tier or imply something can be bought now.
 */
const AREAS = ['home.pricing.', 'usebill.', 'account.usage.', 'docs.billing.', 'adash.attn.'];
const inAreas = (k: string) => AREAS.some((a) => k.startsWith(a));

describe('pricing copy', () => {
	it('English and Spanish have the same keys in these areas', () => {
		const a = Object.keys(en).filter(inAreas).sort();
		const b = Object.keys(es).filter(inAreas).sort();
		expect(b).toEqual(a);
	});

	it('no tier names, old prices or upgrade wording', () => {
		const bad = /\b(Pro|Ultimate|Starter|upgrade|subscribe)\b|\$3\b|\$42|\$2\.50|\$30\b|\$420/i;
		for (const [k, v] of Object.entries(en)) if (inAreas(k)) expect(v, k).not.toMatch(bad);
	});

	it('the old plan, billing and upgrade keys are gone', () => {
		for (const dict of [en, es])
			for (const k of Object.keys(dict))
				expect(k).not.toMatch(/^(upgrade|bill|account\.(plans|billing|payment))\./);
	});

	it('says plainly that billing is not switched on', () => {
		expect(en['home.pricing.metered.notLive']).toMatch(/not switched on/);
		expect(en['usebill.notLive']).toMatch(/not switched on/);
		expect(en['home.pricing.metered.f1']).toMatch(/No base fee/);
	});

	it('the homepage links to no upgrade or checkout', () => {
		const page = readFileSync('src/routes/+page.svelte', 'utf8');
		expect(page).not.toMatch(/\/admin\/upgrade|checkout|billingInterval/);
	});
});
