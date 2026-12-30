/**
 * The invites SpaceBot made for this server, for the listing page.
 *
 * GET    the invites with their use counts, the channels a new one can point at, and how
 *        often the browser's Join button was pressed.
 * POST   make a new invite ({ channelId? }).
 * DELETE revoke one ({ code }). The invite the listing uses cannot be revoked.
 *
 * Every method takes the listing page's own guard. Which invite the listing uses is saved by
 * that page's form, not here.
 */

import { countedClicks, JOIN_CLICKS_FROM } from '$lib/server/browser-stats.js';
import { utcDay } from '$lib/server/site-traffic.js';
import { json } from '@sveltejs/kit';
import {
	createBotInvite,
	listBotInvites,
	listInviteChannels,
	revokeBotInvite,
} from '$lib/discord/invites.js';
import { getGuildMetadata } from '$lib/db/guild-metadata.js';
import { requireListingAdmin } from '$lib/server/listing-assist-auth.js';
import { consumeQuota } from '$lib/server/rate-limit.js';
import { log } from '$lib/db/logger.js';
import { getEnv } from '$lib/env.js';

/** Creating and deleting invites changes someone's server, so keep it bounded. */
const QUOTA = { max: 10, windowSeconds: 600 };

async function setup({ params, cookies, platform }: any) {
	const denied = await requireListingAdmin({ params, cookies, platform });
	if (denied) return { denied };
	const botToken = getEnv('DISCORD_BOT_TOKEN', platform);
	if (!botToken) {
		return {
			denied: json(
				{ error: 'The bot token is not configured on this deployment.' },
				{ status: 503 }
			),
		};
	}
	return { serverId: params.serverId as string, db: platform?.env?.DB, botToken };
}

const refuse = (result: { error?: string; status?: number }) =>
	json({ error: result.error }, { status: result.status || 502 });

async function overQuota(db: any, serverId: string, platform: any) {
	if (await consumeQuota(db, 'listing-invite', serverId, QUOTA, platform)) return null;
	return json(
		{ error: 'Too many invite changes for this server just now. Try again in a few minutes.' },
		{ status: 429 }
	);
}

export async function GET(event: any) {
	const { denied, serverId, db, botToken } = await setup(event);
	if (denied) return denied;

	const metadata = db ? await getGuildMetadata(db, serverId!) : null;
	const [invites, channels, presses] = await Promise.all([
		listBotInvites(botToken!, serverId!),
		listInviteChannels(botToken!, serverId!, {
			rulesChannelId: metadata?.rules_channel_id,
			systemChannelId: metadata?.system_channel_id,
		}),
		db
			?.prepare(
				`SELECT COALESCE(SUM(${countedClicks()}), 0) AS total,
					COALESCE(SUM(CASE WHEN day >= date('now', '-29 days') THEN ${countedClicks()} END), 0) AS recent
				 FROM site_listing_daily WHERE guild_id = ?`
			)
			.bind(serverId)
			.first(),
	]);
	if (!invites.ok) return refuse(invites);

	return json({
		invites: invites.value,
		channels: channels.value ?? [],
		// Until the first counted day, the number of presses is unknown, not zero.
		presses:
			utcDay(new Date()) >= JOIN_CLICKS_FROM
				? { total: Number(presses?.total || 0), recent: Number(presses?.recent || 0) }
				: null,
	});
}

export async function POST(event: any) {
	const { denied, serverId, db, botToken } = await setup(event);
	if (denied) return denied;
	const limited = await overQuota(db, serverId!, event.platform);
	if (limited) return limited;

	const body = await event.request.json().catch(() => ({}));
	const metadata = db ? await getGuildMetadata(db, serverId!) : null;
	const result = await createBotInvite(botToken!, serverId!, {
		channelId: typeof body?.channelId === 'string' && body.channelId ? body.channelId : null,
		rulesChannelId: metadata?.rules_channel_id,
		systemChannelId: metadata?.system_channel_id,
	});
	if (!result.ok) {
		log.warn(`[ListingInvite] No invite for guild ${serverId}: ${result.error}`);
		return refuse(result);
	}
	return json({ invite: result.value });
}

export async function DELETE(event: any) {
	const { denied, serverId, db, botToken } = await setup(event);
	if (denied) return denied;
	const limited = await overQuota(db, serverId!, event.platform);
	if (limited) return limited;

	const body = await event.request.json().catch(() => ({}));
	const code = String(body?.code || '');
	// Read directly: a failed read must refuse the delete, not look like "no listing".
	let saved = '';
	try {
		const row = await db
			.prepare('SELECT invite_url FROM guild_listings WHERE guild_id = ?')
			.bind(serverId)
			.first();
		saved = String(row?.invite_url || '');
	} catch {
		return json(
			{ error: 'Could not check which invite the listing uses. Try again.' },
			{ status: 503 }
		);
	}
	if (code && saved.endsWith(`/${code}`)) {
		return json(
			{ error: 'The server browser uses this invite. Choose another one first.' },
			{ status: 409 }
		);
	}
	const result = await revokeBotInvite(botToken!, serverId!, code);
	return result.ok ? json({ deleted: code }) : refuse(result);
}
