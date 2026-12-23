import { fail } from '@sveltejs/kit';
import { log } from '$lib/db/logger.js';
import { getServerPlan, resolveLimits, CEILINGS } from '$lib/db/server-plans.js';
import {
	getUsageAccount,
	micros,
	monthSpend,
	monthStartSeconds,
	setUsageAccount,
	usageSummary,
	UNIT_COST,
	MAX_CAP_MICROS,
} from '$lib/db/usage.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { tokenAdminGuard, requireFullAdmin } from '$lib/server/token-admin.js';
import { getUsageCounts, DEFAULT_USAGE } from '$lib/server/server-usage-counts.js';

/**
 * Usage and billing for one server: what it used this month that costs SpaceBot money (at cost
 * plus 20%), its monthly cap, whether metered services are switched on, and its safety limits.
 * There are no plans or subscriptions, and nothing charges yet (planning/PRICING.md).
 */
export async function load(event: any) {
	const { db, guild } = await tokenAdminGuard(event);
	const serverId = event.params.serverId;
	const isSuperAdmin = checkIsSuperAdmin(event.cookies.get('discord_user_id'), event.platform);
	try {
		const start = monthStartSeconds();
		const [rows, account, spent, limits, counts] = await Promise.all([
			usageSummary(db, serverId, start, start + 32 * 86400),
			getUsageAccount(db, serverId),
			monthSpend(db, serverId),
			getServerPlan(db, serverId),
			getUsageCounts(db, serverId),
		]);
		return {
			serverId,
			guild,
			isSuperAdmin,
			usage: rows.map((u) => ({
				kind: u.kind,
				unit: u.unit,
				gated: (UNIT_COST as any)[u.kind]?.gated ?? false,
				quantity: Math.round(u.quantity * 100) / 100,
				owed: micros(u.priceMicros),
			})),
			account: {
				enabled: account.enabled,
				capDollars: account.capMicros / 1_000_000,
				cap: micros(account.capMicros),
				spent: micros(spent),
				capReached: spent >= account.capMicros,
			},
			limits: pickLimits(limits),
			ceilings: CEILINGS,
			counts,
			legacySubscription: ['active', 'trialing', 'past_due', 'canceling'].includes(
				(limits as any).stripe_status
			),
		};
	} catch (err: any) {
		log.error(`[Usage] Could not load usage for guild ${serverId}:`, err?.message);
		return {
			serverId,
			guild,
			isSuperAdmin,
			usage: [],
			account: {
				enabled: false,
				capDollars: 5,
				cap: '$5.00',
				spent: '$0.0000',
				capReached: false,
			},
			limits: pickLimits(resolveLimits(null, serverId)),
			ceilings: CEILINGS,
			counts: { ...DEFAULT_USAGE },
			legacySubscription: false,
			loadError: true,
		};
	}
}

function pickLimits(l: any) {
	return {
		max_commands: l.max_commands,
		max_automations: l.max_automations,
		max_api_keys: l.max_api_keys,
		max_webhooks: l.max_webhooks,
		max_inbound_webhooks: l.max_inbound_webhooks,
		stats_retention_days: l.stats_retention_days,
		overridden: l.overridden ?? [],
	};
}

export const actions = {
	usageCap: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const fd = await event.request.formData();
		const dollars = Number(String(fd.get('capDollars') ?? '').trim());
		if (!Number.isFinite(dollars) || dollars < 0 || dollars * 1_000_000 > MAX_CAP_MICROS)
			return fail(400, {
				success: false,
				message: 'Enter an amount from 0 to 1000 dollars.',
			});
		await setUsageAccount(event.platform?.env?.DB, event.params.serverId, {
			capMicros: Math.round(dollars * 1_000_000),
		});
		return { success: true, message: 'Monthly cap saved.' };
	},
	// Until servers can pay, only a superadmin can switch metered services on for a server.
	usageAccess: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		if (!checkIsSuperAdmin(event.cookies.get('discord_user_id'), event.platform))
			return fail(403, {
				success: false,
				message: 'Only a SpaceBot superadmin can do this.',
			});
		const fd = await event.request.formData();
		await setUsageAccount(event.platform?.env?.DB, event.params.serverId, {
			enabled: fd.get('enabled') === 'on',
		});
		return { success: true, message: 'Saved.' };
	},
};
