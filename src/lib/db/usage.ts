/**
 * What servers use that costs SpaceBot money, and what they owe for it: our cost plus 20%.
 * Amounts are whole millionths of a US dollar ("micros"), so a fraction of a cent stays exact.
 *
 * This only records. Nothing is charged from it yet (see planning/RELEASE_ROOMS_PLAN.md, Pricing).
 */

/** The cost of each metered thing, in micros per unit. Source and date: docs/release-rooms.md. */
export const UNIT_COST = {
	// Workers AI Whisper: $0.0005 per audio minute, checked on Cloudflare's pricing page 2026-12-12.
	transcription: { unit: 'audio minute', costMicros: 500 },
} as const;
export type UsageKind = keyof typeof UNIT_COST;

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
	e: { guildId: string; kind: UsageKind; quantity: number; ref?: string | null; now?: number }
) {
	const cost = costOf(e.kind, e.quantity);
	await db
		.prepare(
			`INSERT INTO usage_events (guild_id, kind, quantity, unit, cost_micros, price_micros, ref, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			e.guildId,
			e.kind,
			e.quantity,
			UNIT_COST[e.kind].unit,
			cost,
			priceMicros(cost),
			e.ref ?? null,
			e.now ?? nowSeconds()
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
