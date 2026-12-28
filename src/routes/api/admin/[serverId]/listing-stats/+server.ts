import { json } from '@sveltejs/kit';
import { guardGuildAdmin } from '$lib/server/admin-guild-guard.js';
import { listingStats, syncListingJoins } from '$lib/server/listing-stats.js';
import { getEnv } from '$lib/env.js';

/** One server's browser listing: views, Join clicks and joins, for that server's admins. */
export async function GET(event) {
	const denied = await guardGuildAdmin(event);
	if (denied) return denied;
	const { params, platform, url } = event;
	const db = (platform as any).env.DB;
	const days = Math.min(
		365,
		Math.max(1, Number.parseInt(url.searchParams.get('period') || '30', 10) || 30)
	);

	// Fresh join numbers when someone is looking, at most once a minute.
	const botToken = getEnv('DISCORD_BOT_TOKEN', platform);
	const recent = await db
		.prepare(
			`SELECT 1 AS hit FROM listing_invite_state
			 WHERE guild_id = ? AND checked_at > datetime('now', '-1 minutes')`
		)
		.bind(params.serverId)
		.first();
	if (botToken && !recent) {
		await syncListingJoins(db, botToken, params.serverId).catch(() => {});
	}

	return json(await listingStats(db, params.serverId, days), {
		headers: { 'cache-control': 'no-store' },
	});
}
