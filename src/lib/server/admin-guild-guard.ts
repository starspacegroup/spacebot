/**
 * The access rule the admin stats APIs share: a signed-in server admin whose server has the
 * bot, or a superadmin. Returns the error response to send, or null when the caller may go on.
 */

import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';

export const STATS_PERIODS = new Set(['24h', '1d', '7d', '30d', '90d']);

export function statsPeriod(url: URL): string {
	const asked = url.searchParams.get('period') || '30d';
	return STATS_PERIODS.has(asked) ? asked : '30d';
}

export async function guardGuildAdmin(event: {
	params: Record<string, string>;
	cookies: any;
	platform: any;
}): Promise<Response | null> {
	const { params, cookies, platform } = event;
	const serverId = params.serverId;
	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}
	if (!platform?.env?.DB) return json({ error: 'Database not available' }, { status: 503 });

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });
	return null;
}
