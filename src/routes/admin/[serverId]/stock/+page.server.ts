import { fail, redirect } from '@sveltejs/kit';
import { hasFullAdminPermission } from '$lib/discord/guilds.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import { getGuildMetadata } from '$lib/db/guild-metadata.js';
import {
	MAX_STYLE_HINT,
	parseColorField,
	parseStyleHint,
	saveStockSettings,
} from '$lib/db/stock-settings.js';
import { loadBranding } from '$lib/server/stock-branding-io.js';
import { PERIODS, STYLES } from '$lib/server/stock-chart-core.js';

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent, params, url }: any) {
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	const parentData = await parent();
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, '/login');
	const isSuperAdmin = checkIsSuperAdmin(userId, platform);
	const guild = (parentData.adminGuilds || []).find((g: any) => g.id === params.serverId);
	if (!isSuperAdmin && !guild) throw redirect(302, '/admin');
	if (!isSuperAdmin && !hasFullAdminPermission(guild))
		throw redirect(302, `/admin/${params.serverId}`);

	const db = platform?.env?.DB;
	const [look, meta] = await Promise.all([
		loadBranding(db, params.serverId, url.origin, { needIcon: false }),
		db ? getGuildMetadata(db, params.serverId) : null,
	]);
	return {
		serverId: params.serverId,
		guild,
		settings: look.settings,
		detectedAccent: look.source === 'owner' ? null : (look.branding?.accent ?? null),
		source: look.source,
		hasDescription: Boolean(meta?.description),
		periods: Object.entries(PERIODS).map(([value, p]) => ({ value, label: p.label })),
		styles: [...STYLES],
		maxHint: MAX_STYLE_HINT,
	};
}

/** Mutations are authorized per server by authorizePageMutation (hooks) before they get here. */
export const actions = {
	save: async ({ request, cookies, platform, params }: any) => {
		const userId = cookies.get('discord_user_id');
		if (!userId) return fail(401, { success: false, message: 'Not authenticated' });
		const db = platform?.env?.DB;
		if (!db) return fail(500, { success: false, message: 'Database not available' });

		const fd = await request.formData();
		const colors: Record<string, string | null> = {};
		for (const [field, label] of [
			['accent_color', 'Accent color'],
			['bg_color', 'Background color'],
			['up_color', 'Rising color'],
			['down_color', 'Falling color'],
		] as const) {
			// The color picker always submits a value, so a separate "use" box says whether it counts.
			const on = fd.get(`${field}_on`) === 'on';
			const r = on ? parseColorField(fd.get(field)) : { value: null };
			if ('error' in r) return fail(400, { success: false, message: `${label}: ${r.error}` });
			colors[field] = r.value;
		}

		await saveStockSettings(
			db,
			params.serverId,
			{
				use_branding: fd.get('use_branding') === 'on',
				show_badge: fd.get('show_badge') === 'on',
				accent_color: colors.accent_color,
				bg_color: colors.bg_color,
				up_color: colors.up_color,
				down_color: colors.down_color,
				style_hint: parseStyleHint(fd.get('style_hint')),
				default_period: String(fd.get('default_period') ?? ''),
				default_style: String(fd.get('default_style') ?? ''),
				default_theme: String(fd.get('default_theme') ?? ''),
				default_volume: fd.get('default_volume') === 'on',
			},
			userId
		);
		return { success: true, message: 'Saved. New charts use these settings.' };
	},
};
