import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createSqliteD1 } from './helpers/sqlite-d1';
import {
	CEILINGS,
	LIMIT_KEYS,
	checkPlanLimit,
	cleanOverride,
	deleteServerPlan,
	getServerPlan,
	inboundWebhookLimit,
	resolveLimits,
	upsertServerPlan,
} from '../lib/db/server-plans.js';

/** server_plans as migrations 0025 + 0085/0107 + Stripe columns leave it (the columns we touch). */
const SCHEMA = `CREATE TABLE server_plans (
	guild_id TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'free',
	max_commands INTEGER DEFAULT 3, max_automations INTEGER DEFAULT 9, max_api_keys INTEGER DEFAULT 3,
	max_webhooks INTEGER DEFAULT 5, max_inbound_webhooks INTEGER, log_retention_days INTEGER DEFAULT 90,
	stats_retention_days INTEGER DEFAULT 90, price_cents INTEGER DEFAULT 0, billing_email TEXT,
	billing_notes TEXT, started_at DATETIME, expires_at DATETIME, created_at DATETIME, updated_at DATETIME,
	stripe_customer_id TEXT, stripe_subscription_id TEXT, stripe_status TEXT,
	stripe_current_period_end TEXT, upgraded_by TEXT
);`;

describe('one set of ceilings for every server', () => {
	it('has the agreed values, and advanced stats on for everyone', () => {
		expect(CEILINGS).toMatchObject({
			max_commands: 200,
			max_automations: 200,
			max_api_keys: 50,
			max_webhooks: 100,
			max_inbound_webhooks: 100,
			stats_retention_days: 365,
			advanced_stats: true,
			comparative_stats: true,
		});
	});

	it('property: any server with no row gets exactly the ceilings', () => {
		fc.assert(
			fc.property(fc.stringMatching(/^\d{17,20}$/), (id) => {
				const l = resolveLimits(null, id);
				for (const k of LIMIT_KEYS) expect(l[k]).toBe(CEILINGS[k]);
				expect(l.overridden).toEqual([]);
				expect(l.guild_id).toBe(id);
			})
		);
	});

	it('nothing shown or returned names a tier or a price', async () => {
		const l = await getServerPlan(null, '1');
		expect(JSON.stringify(l)).not.toMatch(/Starter|Pro|Ultimate|price/);
	});
});

describe('old tier rows never make a server worse off', () => {
	it('a Starter row with its old small defaults gets the ceilings', () => {
		const l = resolveLimits(
			{ plan: 'free', max_commands: 3, max_automations: 9, max_api_keys: 3, max_webhooks: 5 },
			'1'
		);
		expect(l.max_commands).toBe(200);
		expect(l.max_automations).toBe(200);
		expect(l.overridden).toEqual([]);
	});

	it('a hand-granted Pro keeps its unlimited commands and automations', () => {
		const l = resolveLimits(
			{ plan: 'pro', max_commands: null, max_automations: null, max_api_keys: 10 },
			'1'
		);
		expect(l.max_commands).toBeNull();
		expect(l.max_automations).toBeNull();
		expect(l.max_api_keys).toBe(50); // the ceiling is more generous than Pro's 10
		expect(l.overridden).toEqual(['max_commands', 'max_automations']);
	});

	it('property: a legacy row is never below the ceiling', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('free', 'pro', 'ultimate', 'enterprise'),
				fc.option(fc.integer({ min: 0, max: 10_000 })),
				(plan, v) => {
					const l = resolveLimits({ plan, max_commands: v }, '1');
					if (v === null) expect(l.max_commands).toBeNull();
					else expect(l.max_commands).toBe(Math.max(v, 200));
				}
			)
		);
	});
});

describe('superadmin overrides', () => {
	it('can raise or lower a limit; empty means the ceiling', () => {
		const l = resolveLimits(
			{ plan: 'custom', max_commands: 1000, max_automations: 5, max_api_keys: null },
			'1'
		);
		expect(l.max_commands).toBe(1000);
		expect(l.max_automations).toBe(5);
		expect(l.max_api_keys).toBe(50);
		expect(l.overridden.sort()).toEqual(['max_automations', 'max_commands']);
	});

	it('cleans input', () => {
		expect(cleanOverride('')).toBeNull();
		expect(cleanOverride(null)).toBeNull();
		expect(cleanOverride(-1)).toBeNull();
		expect(cleanOverride('12.7')).toBe(12);
		expect(cleanOverride(1e12)).toBe(1_000_000);
	});

	it('round-trips through the database and is enforced by checkPlanLimit', async () => {
		const db = createSqliteD1(SCHEMA);
		expect((await checkPlanLimit(db, 'g', 'commands', 199)).allowed).toBe(true);
		expect((await checkPlanLimit(db, 'g', 'commands', 200)).allowed).toBe(false);
		expect(
			(await upsertServerPlan(db, 'g', { max_commands: 2, max_inbound_webhooks: '7' }))
				.success
		).toBe(true);
		const l = await getServerPlan(db, 'g');
		expect(l.max_commands).toBe(2);
		expect(inboundWebhookLimit(l)).toBe(7);
		expect(await checkPlanLimit(db, 'g', 'commands', 2)).toEqual({
			allowed: false,
			limit: 2,
			current: 2,
		});
		expect((await checkPlanLimit(db, 'other', 'commands', 2)).allowed).toBe(true);
		await deleteServerPlan(db, 'g');
		expect((await getServerPlan(db, 'g')).max_commands).toBe(200);
	});

	it('an override never touches the Stripe columns', async () => {
		const db = createSqliteD1(SCHEMA);
		db.exec(
			`INSERT INTO server_plans (guild_id, plan, stripe_subscription_id, stripe_status) VALUES ('g', 'pro', 'sub_1', 'active')`
		);
		await upsertServerPlan(db, 'g', { max_commands: 300 });
		const row: any = await db
			.prepare('SELECT * FROM server_plans WHERE guild_id = ?')
			.bind('g')
			.first();
		expect(row.stripe_subscription_id).toBe('sub_1');
		expect(row.stripe_status).toBe('active');
		expect(row.price_cents).toBe(0);
	});
});
