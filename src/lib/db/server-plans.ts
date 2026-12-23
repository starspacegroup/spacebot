/**
 * Server limits (the `server_plans` table).
 *
 * SpaceBot has no subscriptions and no tiers (planning/DECISIONS.md, 2026-12-13). Every server
 * gets the same generous anti-abuse ceilings below. A superadmin can override any ceiling for one
 * server; the override is stored in that server's `server_plans` row.
 *
 * The table and its Stripe columns are kept as they are (migrations are immutable, and the Stripe
 * columns may serve prepaid credit later). The `plan` column now only says how to read a row:
 *
 *  - `custom`: written by the superadmin limits editor. A non-null column is the exact limit for
 *    that server (higher or lower than the ceiling); NULL means "use the ceiling".
 *  - anything else (`free`, `pro`, `ultimate`): a row from the old tier model. Those columns were
 *    filled with the old tier defaults, and NULL meant unlimited. Such a row never makes a server
 *    worse off than the ceiling: each limit is the more generous of the stored value and the
 *    ceiling, and a stored NULL stays unlimited (so a hand-granted Pro keeps what it had).
 */

import { log } from './logger.js';

/**
 * The one set of ceilings, the same for every server. They exist to stop abuse of shared
 * resources (D1 rows, gateway work, outbound requests), not to sell anything.
 */
export const CEILINGS = {
	max_commands: 200,
	max_automations: 200,
	max_api_keys: 50,
	max_webhooks: 100,
	max_inbound_webhooks: 100,
	/** Logs are pruned by the global jobs; there is no per-server log limit. */
	log_retention_days: null as number | null,
	stats_retention_days: 365,
	advanced_stats: true,
	comparative_stats: true,
} as const;

/** The limit columns a superadmin may override per server. */
export const LIMIT_KEYS = [
	'max_commands',
	'max_automations',
	'max_api_keys',
	'max_webhooks',
	'max_inbound_webhooks',
	'log_retention_days',
	'stats_retention_days',
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

export const OVERRIDE_PLAN = 'custom';

export type ServerLimits = {
	guild_id: string;
	max_commands: number | null;
	max_automations: number | null;
	max_api_keys: number | null;
	max_webhooks: number | null;
	max_inbound_webhooks: number | null;
	log_retention_days: number | null;
	stats_retention_days: number | null;
	advanced_stats: boolean;
	comparative_stats: boolean;
	/** The limit keys that differ from the ceilings for this server. */
	overridden: LimitKey[];
	[key: string]: any;
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** null is "unlimited"; the larger number otherwise. */
function moreGenerous(a: number | null, b: number | null): number | null {
	if (a === null || b === null) return null;
	return Math.max(a, b);
}

/**
 * The effective limits for a stored row (or none). Pure, so it can be tested without a database.
 */
export function resolveLimits(row: any, guildId: string): ServerLimits {
	const out: any = { ...(row || {}), ...CEILINGS, guild_id: guildId, overridden: [] };
	if (!row) return out;
	const custom = row.plan === OVERRIDE_PLAN;
	for (const key of LIMIT_KEYS) {
		const stored = row[key];
		if (stored === undefined) continue;
		const ceiling = CEILINGS[key];
		let value: number | null;
		if (custom) {
			value = isNum(stored) ? Math.max(0, Math.floor(stored)) : ceiling;
		} else {
			value = moreGenerous(isNum(stored) ? stored : null, ceiling);
		}
		out[key] = value;
		if (value !== ceiling) out.overridden.push(key);
	}
	return out;
}

/**
 * The limits for a guild: the ceilings, with any per-server override applied.
 * Never throws; on a database error it answers with the ceilings.
 */
export async function getServerPlan(db: any, guildId: string): Promise<ServerLimits> {
	if (!db || !guildId) return resolveLimits(null, guildId);
	try {
		const row = await db
			.prepare('SELECT * FROM server_plans WHERE guild_id = ?')
			.bind(guildId)
			.first();
		return resolveLimits(row, guildId);
	} catch (error) {
		log.error('[ServerPlans] Error getting limits for guild:', guildId, error);
		return resolveLimits(null, guildId);
	}
}

/** Incoming-webhook limit for a resolved limits object. Returns null for unlimited. */
export function inboundWebhookLimit(plan: any): number | null {
	const stored = plan?.max_inbound_webhooks;
	if (stored === null) return null;
	if (isNum(stored)) return stored;
	return CEILINGS.max_inbound_webhooks;
}

/** Every stored row (servers with an override or a legacy row). */
export async function getAllServerPlans(db: any): Promise<any[]> {
	if (!db) return [];
	try {
		const result = await db
			.prepare('SELECT * FROM server_plans ORDER BY updated_at DESC')
			.all();
		return result?.results || [];
	} catch (error) {
		log.error('[ServerPlans] Error getting all plans:', error);
		return [];
	}
}

/** Clean an override value: a whole number >= 0, or null for "use the ceiling". */
export function cleanOverride(v: unknown): number | null {
	if (v === null || v === undefined || v === '') return null;
	const n = typeof v === 'number' ? v : Number(v);
	if (!Number.isFinite(n) || n < 0) return null;
	return Math.min(1_000_000, Math.floor(n));
}

/**
 * Store a superadmin's per-server overrides. Each limit is a number or null (= the ceiling).
 * The row becomes a `custom` row; Stripe columns are left untouched.
 */
export async function upsertServerPlan(
	db: any,
	guildId: string,
	data: Partial<Record<LimitKey, unknown>> & { billing_notes?: string | null }
): Promise<{ success: boolean; error?: string }> {
	if (!db || !guildId) return { success: false, error: 'Missing database or guild ID' };
	const v = LIMIT_KEYS.map((k) => cleanOverride(data[k]));
	try {
		await db
			.prepare(
				`INSERT INTO server_plans (
          guild_id, plan,
          max_commands, max_automations, max_api_keys, max_webhooks, max_inbound_webhooks,
          log_retention_days, stats_retention_days,
          price_cents, billing_notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, datetime('now'), datetime('now'))
        ON CONFLICT(guild_id) DO UPDATE SET
          plan = excluded.plan,
          max_commands = excluded.max_commands,
          max_automations = excluded.max_automations,
          max_api_keys = excluded.max_api_keys,
          max_webhooks = excluded.max_webhooks,
          max_inbound_webhooks = excluded.max_inbound_webhooks,
          log_retention_days = excluded.log_retention_days,
          stats_retention_days = excluded.stats_retention_days,
          price_cents = 0,
          billing_notes = excluded.billing_notes,
          updated_at = datetime('now')`
			)
			.bind(guildId, OVERRIDE_PLAN, ...v, data.billing_notes || null)
			.run();
		log.info(`[ServerPlans] Stored limit overrides for guild ${guildId}`);
		return { success: true };
	} catch (error: any) {
		log.error('[ServerPlans] Error storing overrides:', error);
		return { success: false, error: error.message || String(error) };
	}
}

/** Remove a server's overrides (back to the ceilings). */
export async function deleteServerPlan(db: any, guildId: string) {
	if (!db || !guildId) return { success: false, error: 'Missing database or guild ID' };
	try {
		await db.prepare('DELETE FROM server_plans WHERE guild_id = ?').bind(guildId).run();
		log.info(`[ServerPlans] Removed overrides for guild ${guildId}`);
		return { success: true };
	} catch (error: any) {
		log.error('[ServerPlans] Error deleting plan:', error);
		return { success: false, error: error.message || String(error) };
	}
}

/**
 * Is a guild under its ceiling for a feature?
 * @returns allowed, the limit (null = unlimited) and the current count
 */
export async function checkPlanLimit(
	db: any,
	guildId: string,
	feature: 'commands' | 'automations' | 'api_keys' | 'webhooks' | 'inbound_webhooks',
	currentCount: number
): Promise<{ allowed: boolean; limit: number | null; current: number }> {
	const limits = await getServerPlan(db, guildId);
	const limit = limits[`max_${feature}`];
	if (limit === null || limit === undefined) {
		return { allowed: true, limit: null, current: currentCount };
	}
	return { allowed: currentCount < limit, limit, current: currentCount };
}

/** The message a server sees at a ceiling. No upgrade exists; a person can raise it. */
export function ceilingMessage(what: string, limit: number | null): string {
	return `This server reached the safety limit of ${limit} ${what}. The limit is there to stop abuse, not to sell anything; ask a SpaceBot admin in the support server if you need it raised.`;
}

// ─── Stripe (dormant) ───────────────────────────────────────────────────────
// Nothing calls these while the billing routes answer 410. They are kept so prepaid credit can
// reuse the customer columns later. They only touch Stripe columns, never limits.

export async function updateStripeBilling(db: any, guildId: string, stripeData: any) {
	if (!db || !guildId) return { success: false, error: 'Missing database or guild ID' };
	try {
		await db
			.prepare(
				`INSERT INTO server_plans (
          guild_id, plan, stripe_customer_id, stripe_subscription_id, stripe_status,
          stripe_current_period_end, upgraded_by, created_at, updated_at
        ) VALUES (?, 'free', ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(guild_id) DO UPDATE SET
          stripe_customer_id = COALESCE(excluded.stripe_customer_id, server_plans.stripe_customer_id),
          stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, server_plans.stripe_subscription_id),
          stripe_status = COALESCE(excluded.stripe_status, server_plans.stripe_status),
          stripe_current_period_end = COALESCE(excluded.stripe_current_period_end, server_plans.stripe_current_period_end),
          upgraded_by = COALESCE(excluded.upgraded_by, server_plans.upgraded_by),
          updated_at = datetime('now')`
			)
			.bind(
				guildId,
				stripeData.stripe_customer_id || null,
				stripeData.stripe_subscription_id || null,
				stripeData.stripe_status || null,
				stripeData.stripe_current_period_end || null,
				stripeData.upgraded_by || null
			)
			.run();
		return { success: true };
	} catch (error: any) {
		log.error('[ServerPlans] Error updating Stripe billing:', error);
		return { success: false, error: error.message || String(error) };
	}
}

export async function getPlanBySubscriptionId(db: any, subscriptionId: string) {
	if (!db || !subscriptionId) return null;
	try {
		return await db
			.prepare('SELECT * FROM server_plans WHERE stripe_subscription_id = ?')
			.bind(subscriptionId)
			.first();
	} catch (error) {
		log.error('[ServerPlans] Error finding plan by subscription:', error);
		return null;
	}
}

export async function getPlanByCustomerId(db: any, customerId: string) {
	if (!db || !customerId) return null;
	try {
		return await db
			.prepare('SELECT * FROM server_plans WHERE stripe_customer_id = ?')
			.bind(customerId)
			.first();
	} catch (error) {
		log.error('[ServerPlans] Error finding plan by customer:', error);
		return null;
	}
}

/** Mark a Stripe subscription as canceled. Limits are not touched: there are no tiers. */
export async function downgradeToFree(db: any, guildId: string) {
	if (!db || !guildId) return { success: false, error: 'Missing database or guild ID' };
	try {
		await db
			.prepare(
				`UPDATE server_plans SET stripe_status = 'canceled', updated_at = datetime('now') WHERE guild_id = ?`
			)
			.bind(guildId)
			.run();
		return { success: true };
	} catch (error: any) {
		log.error('[ServerPlans] Error marking subscription canceled:', error);
		return { success: false, error: error.message || String(error) };
	}
}
