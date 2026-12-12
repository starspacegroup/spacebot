import { json } from '@sveltejs/kit';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import {
	ALERT_CATEGORIES,
	getAlertSettings,
	setAlertPreference,
} from '$lib/server/superadmin-notifications.js';

/**
 * The signed-in superadmin's own DM alert choices. Each superadmin has their
 * own set, so this never reads or writes anyone else's.
 */

export async function GET({ cookies, platform }) {
	const userId = cookies.get('discord_user_id');
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	return json({ categories: ALERT_CATEGORIES, alerts: await getAlertSettings(db, userId) });
}

export async function PATCH({ cookies, platform, request }) {
	const userId = cookies.get('discord_user_id');
	if (!checkIsSuperAdmin(userId, platform)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	let body;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid request body' }, { status: 400 });
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'Request body must be a JSON object' }, { status: 400 });
	}
	if (typeof body.category !== 'string') {
		return json({ error: 'category must be a string' }, { status: 400 });
	}
	if (typeof body.enabled !== 'boolean') {
		return json({ error: 'enabled must be a boolean' }, { status: 400 });
	}
	if (!ALERT_CATEGORIES.some((c) => c.key === body.category)) {
		return json({ error: 'Unknown alert category' }, { status: 400 });
	}

	try {
		const result = await setAlertPreference(db, userId, body.category, body.enabled);
		if (!result.success) {
			return json({ error: result.error || 'Failed to update setting' }, { status: 500 });
		}
		return json({ success: true, alerts: await getAlertSettings(db, userId) });
	} catch {
		return json({ error: 'Failed to update setting' }, { status: 500 });
	}
}
