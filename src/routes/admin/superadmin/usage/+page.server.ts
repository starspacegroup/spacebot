import {
	getAllUsageAccounts,
	micros,
	monthStartSeconds,
	nowSeconds,
	usageByServer,
	UNIT_COST,
} from '$lib/db/usage.js';

/**
 * What each server used this month that costs SpaceBot money: real spend per server, so David can
 * decide whether to gate the shadow-metered AI features. Superadmin only (the layout guards it).
 */
export async function load({ platform, url }: any) {
	const db = platform?.env?.DB;
	const now = nowSeconds();
	const back = Math.min(12, Math.max(0, Number(url.searchParams.get('back')) || 0));
	const d = new Date(monthStartSeconds(now) * 1000);
	const from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1) / 1000;
	const to = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back + 1, 1) / 1000;
	const empty = { rows: [], servers: [], totals: { cost: '$0.0000', price: '$0.0000' } };
	if (!db) return { back, month: new Date(from * 1000).toISOString().slice(0, 7), ...empty };
	let rows: Awaited<ReturnType<typeof usageByServer>> = [];
	let accounts: Map<string, { enabled: boolean; capMicros: number }> = new Map();
	try {
		[rows, accounts] = await Promise.all([
			usageByServer(db, from, to),
			getAllUsageAccounts(db),
		]);
	} catch {
		rows = [];
	}
	const byServer = new Map<string, { cost: number; price: number; events: number }>();
	for (const r of rows) {
		const s = byServer.get(r.guildId) ?? { cost: 0, price: 0, events: 0 };
		s.cost += r.costMicros;
		s.price += r.priceMicros;
		s.events += r.events;
		byServer.set(r.guildId, s);
	}
	const totalCost = rows.reduce((a, r) => a + r.costMicros, 0);
	const totalPrice = rows.reduce((a, r) => a + r.priceMicros, 0);
	return {
		back,
		month: new Date(from * 1000).toISOString().slice(0, 7),
		rows: rows.map((r) => ({
			guildId: r.guildId,
			kind: r.kind,
			gated: (UNIT_COST as any)[r.kind]?.gated ?? false,
			unit: r.unit,
			events: r.events,
			quantity: Math.round(r.quantity * 100) / 100,
			cost: micros(r.costMicros),
			price: micros(r.priceMicros),
			estimatedEvents: r.estimatedEvents,
		})),
		servers: [...byServer.entries()]
			.sort((a, b) => b[1].cost - a[1].cost)
			.map(([guildId, s]) => {
				const acct = accounts.get(guildId);
				return {
					guildId,
					events: s.events,
					cost: micros(s.cost),
					price: micros(s.price),
					enabled: acct?.enabled ?? false,
					cap: acct ? micros(acct.capMicros) : null,
				};
			}),
		totals: { cost: micros(totalCost), price: micros(totalPrice) },
	};
}
