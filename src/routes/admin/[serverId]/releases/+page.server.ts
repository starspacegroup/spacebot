import { fail, redirect } from '@sveltejs/kit';
import { getBuiltInCommandsForGuild } from '$lib/db/commands.js';
import { createAgent, listAgents, revokeAgent } from '$lib/db/recorder.js';
import {
	countSignatures,
	createRelease,
	getSettings,
	listReleases,
	liveSession,
	saveSettings,
} from '$lib/db/releases.js';
import { DEFAULT_RELEASE, LIMITS, NOTIFY_EVENTS } from '$lib/releases/engine.js';
import {
	getUsageAccount,
	micros,
	monthSpend,
	setUsageAccount,
	usageSummary,
} from '$lib/db/usage.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import {
	pickerData,
	releaseAdminGuard,
	requireFullAdmin,
	requireReleases,
} from '$lib/server/release-admin.js';

export async function load(event: any) {
	const { db, guild } = await releaseAdminGuard(event);
	const serverId = event.params.serverId;
	const [settings, releases, agents, builtIn, pickers] = await Promise.all([
		getSettings(db, serverId),
		listReleases(db, serverId),
		listAgents(db, serverId),
		getBuiltInCommandsForGuild(db, serverId).catch(() => []),
		pickerData(db, serverId),
	]);
	const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) / 1000;
	const usage = (await usageSummary(db, serverId, monthStart, monthStart + 32 * 86400)).map(
		(u) => ({
			kind: u.kind,
			unit: u.unit,
			quantity: Math.round(u.quantity * 100) / 100,
			owed: micros(u.priceMicros),
		})
	);
	const account = await getUsageAccount(db, serverId);
	const spent = await monthSpend(db, serverId);
	const rows = [];
	for (const r of releases)
		rows.push({
			id: r.id,
			name: r.name,
			enabled: r.enabled,
			signed: await countSignatures(db, r.id),
			live: !!(await liveSession(db, r.id)),
		});
	return {
		serverId,
		guild,
		settings,
		releases: rows,
		usage,
		account: {
			enabled: account.enabled,
			capDollars: account.capMicros / 1_000_000,
			spent: micros(spent),
		},
		isSuperAdmin: checkIsSuperAdmin(event.cookies.get('discord_user_id'), event.platform),
		agents,
		pickers,
		limits: { releases: LIMITS.releasesPerServer, agents: LIMITS.agentsPerServer },
		notifyEvents: NOTIFY_EVENTS,
		commandOn: !!builtIn.find((c: any) => c.name === 'release')?.enabled,
	};
}

export const actions = {
	settings: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const current = await getSettings(db, event.params.serverId);
		const rawDays = String(fd.get('retentionDays') ?? '').trim();
		const days = rawDays === '' ? null : Number(rawDays);
		await saveSettings(db, {
			...current,
			enabled: fd.get('enabled') === 'on',
			hostRoleIds: fd
				.getAll('hostRoleIds')
				.map(String)
				.filter((x) => /^\d{17,20}$/.test(x))
				.slice(0, LIMITS.roles),
			hostChannelId: /^\d{17,20}$/.test(String(fd.get('hostChannelId')))
				? String(fd.get('hostChannelId'))
				: null,
			hostPingRoleId: /^\d{17,20}$/.test(String(fd.get('hostPingRoleId')))
				? String(fd.get('hostPingRoleId'))
				: null,
			notifyOn: fd
				.getAll('notifyOn')
				.map(String)
				.filter((x) => (NOTIFY_EVENTS as readonly string[]).includes(x)),
			retentionDays:
				days !== null && Number.isFinite(days) && days >= 1
					? Math.min(Math.trunc(days), LIMITS.retentionDays)
					: null,
		});
		return { success: true, message: 'Saved.' };
	},

	create: async (event: any) => {
		const denied = await requireReleases(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const res: any = await createRelease(
			db,
			event.params.serverId,
			{
				...DEFAULT_RELEASE,
				name: String(fd.get('name') ?? '')
					.trim()
					.slice(0, LIMITS.nameLength),
			},
			event.cookies.get('discord_user_id')
		);
		if (!res.ok) return fail(400, { success: false, message: res.error });
		throw redirect(303, `/admin/${event.params.serverId}/releases/${res.id}`);
	},

	agentCreate: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const res = await createAgent(
			db,
			event.params.serverId,
			String(fd.get('name') ?? ''),
			event.cookies.get('discord_user_id')
		);
		if (!res.ok)
			return fail(400, { success: false, message: (res as { error: string }).error });
		// The token is shown once, in this response, and never stored.
		return {
			success: true,
			message: 'Agent made. Copy the token now: it is not shown again.',
			token: res.token,
		};
	},

	usageCap: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const dollars = Number(String(fd.get('capDollars') ?? '').trim());
		if (!Number.isFinite(dollars) || dollars < 0)
			return fail(400, { success: false, message: 'Enter an amount in dollars, 0 or more.' });
		await setUsageAccount(db, event.params.serverId, {
			capMicros: Math.round(dollars * 1_000_000),
		});
		return { success: true, message: 'Monthly cap saved.' };
	},
	// Until servers can pay, only a superadmin can switch hosted services on for a server.
	usageAccess: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		if (!checkIsSuperAdmin(event.cookies.get('discord_user_id'), event.platform))
			return fail(403, {
				success: false,
				message: 'Only a SpaceBot superadmin can do this.',
			});
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		await setUsageAccount(db, event.params.serverId, { enabled: fd.get('enabled') === 'on' });
		return { success: true, message: 'Saved.' };
	},
	agentRevoke: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const id = Number(fd.get('id'));
		if (!Number.isInteger(id)) return fail(400, { success: false, message: 'Bad request' });
		await revokeAgent(db, event.params.serverId, id);
		return { success: true, message: 'Agent revoked.' };
	},
};
