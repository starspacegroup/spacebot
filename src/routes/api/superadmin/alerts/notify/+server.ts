/**
 * Superadmin DM alerts raised by the gateway.
 *
 * The gateway sees the server joins and leaves but has no database and no
 * session, so it asks the edge app to do the sending. It authenticates with the
 * bot token, like the join-sync call, and may raise only the two server alerts.
 */

import { json } from '@sveltejs/kit';
import { notifyServerJoined, notifyServerLeft } from '$lib/server/superadmin-notifications.js';

const GATEWAY_ALERTS = { server_joined: notifyServerJoined, server_left: notifyServerLeft };

function checkIsBotRequest(request, platform) {
	const authHeader = request.headers.get('Authorization');
	const botToken =
		platform?.env?.DISCORD_BOT_TOKEN ||
		(typeof process !== 'undefined' ? process.env?.DISCORD_BOT_TOKEN : '');
	return Boolean(botToken) && authHeader === `Bot ${botToken}`;
}

export async function POST({ request, platform }) {
	if (!checkIsBotRequest(request, platform)) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid request body' }, { status: 400 });
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ error: 'Request body must be a JSON object' }, { status: 400 });
	}

	const send = Object.hasOwn(GATEWAY_ALERTS, body.category)
		? GATEWAY_ALERTS[body.category]
		: null;
	if (!send) return json({ error: 'Unknown alert category' }, { status: 400 });

	const guild = body.guild;
	if (!guild || typeof guild.id !== 'string' || !/^\d{17,20}$/.test(guild.id)) {
		return json({ error: 'guild.id must be a snowflake' }, { status: 400 });
	}

	const result = await send(platform, {
		id: guild.id,
		name: typeof guild.name === 'string' ? guild.name.slice(0, 100) : undefined,
		memberCount: Number.isFinite(guild.memberCount) ? guild.memberCount : undefined,
	});
	return json({ success: result.success !== false, skipped: result.skipped === true });
}
