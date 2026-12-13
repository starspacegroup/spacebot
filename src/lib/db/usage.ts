/**
 * What servers use that costs SpaceBot money, and what they owe for it: our cost plus 20%.
 * Amounts are whole millionths of a US dollar ("micros"), so a fraction of a cent stays exact.
 *
 * This only records. Nothing is charged from it yet (see planning/RELEASE_ROOMS_PLAN.md, Pricing).
 */

/**
 * Every kind of use that costs SpaceBot money per use, with its unit and our cost per unit in
 * micros. Sources and dates are in planning/PRICING.md (workspace repo) and docs/release-rooms.md.
 *
 * `gated` kinds need the server's usage switch on and its cap not reached. Shadow kinds are only
 * recorded, so David can see real spend before deciding whether to gate them.
 */
export const UNIT_COST = {
	transcription: {
		unit: 'audio minute',
		costMicros: 500,
		gated: true,
		source: 'Workers AI whisper-large-v3-turbo $0.0005/audio minute, developers.cloudflare.com/workers-ai/platform/pricing, 2026-12-13',
	},
	ai_chat: {
		unit: 'neuron',
		costMicros: 11,
		gated: false,
		source: 'Workers AI $0.011 per 1,000 neurons, developers.cloudflare.com/workers-ai/platform/pricing, 2026-12-13',
	},
	ai_image: {
		unit: 'neuron',
		costMicros: 11,
		gated: false,
		source: 'Workers AI $0.011 per 1,000 neurons; SDXL Lightning is listed at $0.00 per step, 2026-12-13',
	},
	listing_draft: {
		unit: 'neuron',
		costMicros: 11,
		gated: false,
		source: 'Workers AI $0.011 per 1,000 neurons, 2026-12-13',
	},
	idea_draft: {
		unit: 'neuron',
		costMicros: 11,
		gated: false,
		source: 'Workers AI $0.011 per 1,000 neurons, 2026-12-13',
	},
} as const;
export type UsageKind = keyof typeof UNIT_COST;
export const USAGE_KINDS = Object.keys(UNIT_COST) as UsageKind[];
export const isUsageKind = (k: unknown): k is UsageKind =>
	typeof k === 'string' && Object.prototype.hasOwnProperty.call(UNIT_COST, k);

/** Buckets for use that belongs to no server. */
export const DM_BUCKET = 'dm';
export const PLATFORM_BUCKET = 'platform';

/** Our margin: 20% on top of cost, as a ratio 12/10 so the maths stays in whole numbers. */
export const MARKUP = { numerator: 12n, denominator: 10n } as const;

/** What the server owes for a cost: cost plus 20%, rounded up to a whole micro. */
export function priceMicros(costMicros: number): number {
	if (!Number.isSafeInteger(costMicros) || costMicros < 0) return 0;
	const scaled = BigInt(costMicros) * MARKUP.numerator;
	return Number((scaled + MARKUP.denominator - 1n) / MARKUP.denominator);
}

export const micros = (n: number) => `$${(n / 1_000_000).toFixed(n >= 10_000 ? 2 : 4)}`;

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Cost of a quantity of a metered kind, rounded up to a whole micro. */
export function costOf(kind: UsageKind, quantity: number): number {
	if (!Number.isFinite(quantity) || quantity <= 0) return 0;
	return Math.ceil(quantity * UNIT_COST[kind].costMicros);
}

export async function recordUsage(
	db: any,
	e: {
		guildId: string;
		kind: UsageKind;
		quantity: number;
		ref?: string | null;
		now?: number;
		estimated?: boolean;
	}
) {
	const cost = costOf(e.kind, e.quantity);
	await db
		.prepare(
			`INSERT INTO usage_events (guild_id, kind, quantity, unit, cost_micros, price_micros, ref, created_at, estimated)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			e.guildId,
			e.kind,
			e.quantity,
			UNIT_COST[e.kind].unit,
			cost,
			priceMicros(cost),
			e.ref ?? null,
			e.now ?? nowSeconds(),
			e.estimated ? 1 : 0
		)
		.run();
	return { costMicros: cost, priceMicros: priceMicros(cost) };
}

/** Totals for a server between two times, per kind. */
export async function usageSummary(db: any, guildId: string, from: number, to: number) {
	const { results } = await db
		.prepare(
			`SELECT kind, unit, SUM(quantity) AS quantity, SUM(cost_micros) AS cost, SUM(price_micros) AS price
			 FROM usage_events WHERE guild_id = ? AND created_at >= ? AND created_at < ?
			 GROUP BY kind, unit`
		)
		.bind(guildId, from, to)
		.all();
	return (results ?? []).map((r: any) => ({
		kind: String(r.kind),
		unit: String(r.unit),
		quantity: Number(r.quantity),
		costMicros: Number(r.cost),
		priceMicros: Number(r.price),
	}));
}

/** Every server's totals for a period, per kind: the superadmin spend view. */
export async function usageByServer(db: any, from: number, to: number) {
	const { results } = await db
		.prepare(
			`SELECT guild_id, kind, unit, COUNT(*) AS events, SUM(quantity) AS quantity,
			        SUM(cost_micros) AS cost, SUM(price_micros) AS price,
			        SUM(CASE WHEN estimated = 1 THEN 1 ELSE 0 END) AS estimated
			 FROM usage_events WHERE created_at >= ? AND created_at < ?
			 GROUP BY guild_id, kind, unit ORDER BY cost DESC`
		)
		.bind(from, to)
		.all();
	return (results ?? []).map((r: any) => ({
		guildId: String(r.guild_id),
		kind: String(r.kind),
		unit: String(r.unit),
		events: Number(r.events),
		quantity: Number(r.quantity),
		costMicros: Number(r.cost),
		priceMicros: Number(r.price),
		estimatedEvents: Number(r.estimated ?? 0),
	}));
}

export const DEFAULT_CAP_MICROS = 5_000_000; // $5.00 a month, until the owner changes it
export const MAX_CAP_MICROS = 1_000_000_000; // $1,000

export type UsageAccount = { enabled: boolean; capMicros: number };

export async function getUsageAccount(db: any, guildId: string): Promise<UsageAccount> {
	const row = await db
		.prepare('SELECT enabled, monthly_cap_micros FROM usage_accounts WHERE guild_id = ?')
		.bind(guildId)
		.first();
	return row
		? { enabled: !!row.enabled, capMicros: Number(row.monthly_cap_micros) }
		: { enabled: false, capMicros: DEFAULT_CAP_MICROS };
}

/** Every stored usage account (servers whose switch or cap was ever set). */
export async function getAllUsageAccounts(db: any): Promise<Map<string, UsageAccount>> {
	const { results } = await db
		.prepare('SELECT guild_id, enabled, monthly_cap_micros FROM usage_accounts')
		.all();
	return new Map(
		(results ?? []).map((r: any) => [
			String(r.guild_id),
			{ enabled: !!r.enabled, capMicros: Number(r.monthly_cap_micros) },
		])
	);
}

/** Change one or both fields; the other keeps its value. Caps are clamped to 0..MAX. */
export async function setUsageAccount(
	db: any,
	guildId: string,
	change: { enabled?: boolean; capMicros?: number },
	now = nowSeconds()
) {
	const cur = await getUsageAccount(db, guildId);
	const enabled = change.enabled ?? cur.enabled;
	const raw = change.capMicros ?? cur.capMicros;
	const cap = Number.isFinite(raw)
		? Math.min(MAX_CAP_MICROS, Math.max(0, Math.floor(raw)))
		: cur.capMicros;
	await db
		.prepare(
			`INSERT INTO usage_accounts (guild_id, enabled, monthly_cap_micros, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled,
			   monthly_cap_micros = excluded.monthly_cap_micros, updated_at = excluded.updated_at`
		)
		.bind(guildId, enabled ? 1 : 0, cap, now)
		.run();
	return { enabled, capMicros: cap };
}

export const monthStartSeconds = (now = nowSeconds()) => {
	const d = new Date(now * 1000);
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
};

/** What a server has been charged for this calendar month (UTC), in micros. */
export async function monthSpend(db: any, guildId: string, now = nowSeconds()): Promise<number> {
	const start = monthStartSeconds(now);
	const row = await db
		.prepare(
			'SELECT COALESCE(SUM(price_micros), 0) AS total FROM usage_events WHERE guild_id = ? AND created_at >= ?'
		)
		.bind(guildId, start)
		.first();
	return Number(row?.total ?? 0);
}

export type HostedVerdict = { ok: true } | { ok: false; reason: 'not_enabled' | 'cap_reached' };

/**
 * May this server use a hosted service now? Only if it can pay (enabled) and has not reached
 * its monthly cap. No plan or subscription is involved.
 */
export async function canUseHosted(
	db: any,
	guildId: string,
	now = nowSeconds()
): Promise<HostedVerdict> {
	const acct = await getUsageAccount(db, guildId);
	if (!acct.enabled) return { ok: false, reason: 'not_enabled' };
	if ((await monthSpend(db, guildId, now)) >= acct.capMicros)
		return { ok: false, reason: 'cap_reached' };
	return { ok: true };
}
