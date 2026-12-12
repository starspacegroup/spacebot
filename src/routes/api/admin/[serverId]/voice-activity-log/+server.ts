import { json } from '@sveltejs/kit';
import { refuseUnlessGuildAdmin } from '$lib/server/guild-admin-access.js';
import {
	getVoiceActivityLogPage,
	getVoiceEventTypeOptions,
	parseVoiceActivityQuery,
} from '$lib/server/voice-activity-log.js';

export async function GET({ params, cookies, platform, url }) {
	const { serverId } = params;

	if (!/^\d{17,20}$/.test(serverId || '')) {
		return json({ error: 'Invalid server id' }, { status: 400 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) {
		return json({ error: 'Database not available' }, { status: 503 });
	}

	const userId = cookies.get('discord_user_id');
	const accessToken = cookies.get('discord_access_token');

	if (!userId || !accessToken) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const refused = await refuseUnlessGuildAdmin(serverId, cookies, platform);
	if (refused) return json({ error: refused.error }, { status: refused.status });

	const query = parseVoiceActivityQuery(url.searchParams);
	const page = await getVoiceActivityLogPage(db, serverId, query);

	return json(
		{
			entries: page.entries,
			pagination: page.pagination,
			filters: {
				search: query.search,
				eventType: query.eventType,
				sortOrder: query.sortOrder,
				startDate: query.rawStartDate,
				endDate: query.rawEndDate,
			},
			eventTypeOptions: getVoiceEventTypeOptions(),
		},
		{
			headers: {
				'cache-control': 'no-store',
			},
		}
	);
}
