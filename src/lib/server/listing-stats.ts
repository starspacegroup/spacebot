/**
 * How one server's browser listing performs: card views, page views, Join clicks, and the
 * people who joined through the listing's own invite.
 *
 * Joins come from the invite's use count, read now and then. A read adds the rise since the
 * last one, and only the writer that moved the stored count may add, so two reads at once
 * cannot count a person twice.
 */
import { JOIN_CLICKS_FROM, countedClicks } from './browser-stats.js';
import { isInBrowser } from '$lib/db/server-listings.js';
import { listBotInvites } from '$lib/discord/invites.js';
import { utcDay } from '$lib/server/site-traffic.js';
import { log } from '$lib/db/logger.js';

type Db = any;

const SWEEP_BATCH = 20;
export const CHECK_EVERY_MINUTES = 15;

const savedCode = (url: unknown) => String(url || '').match(/\/([A-Za-z0-9-]+)\/?$/)?.[1] ?? '';

/** Read the listing invite's use count and record any new joins. */
export async function syncListingJoins(
	db: Db,
	botToken: string,
	guildId: string,
	now = new Date()
): Promise<{ added: number }> {
	const none = { added: 0 };
	// The state is read before Discord, so a count older than the stored one never wins.
	const state: any = await db
		.prepare('SELECT * FROM listing_invite_state WHERE guild_id = ?')
		.bind(guildId)
		.first();
	const listing: any = await db
		.prepare('SELECT invite_url FROM guild_listings WHERE guild_id = ?')
		.bind(guildId)
		.first();
	const code = savedCode(listing?.invite_url);
	const seen = () =>
		db
			.prepare(
				`INSERT INTO listing_invite_state (guild_id, checked_at) VALUES (?, datetime('now'))
				 ON CONFLICT (guild_id) DO UPDATE SET checked_at = datetime('now')`
			)
			.bind(guildId)
			.run();

	const list = code ? await listBotInvites(botToken, guildId) : null;
	// Discord would not say: keep what we know and try again later.
	if (list && !list.ok) {
		await seen();
		return none;
	}
	const invite = list?.value!.find((i) => i.code === code);
	if (invite && invite.uses === null) {
		await seen();
		return none;
	}

	const day = utcDay(now);
	if (!invite || state?.code !== invite.code) {
		// A new or different invite starts from its count now. A read that arrives after another
		// has already started this invite must not move its count back.
		await db
			.prepare(
				`INSERT INTO listing_invite_state (guild_id, code, last_uses, counted_since)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT (guild_id) DO UPDATE SET code = excluded.code,
				   last_uses = excluded.last_uses, checked_at = datetime('now'),
				   counted_since = COALESCE(listing_invite_state.counted_since, excluded.counted_since)
				 WHERE listing_invite_state.code IS NOT excluded.code`
			)
			.bind(guildId, invite?.code ?? null, invite?.uses ?? 0, invite ? day : null)
			.run();
		await seen();
		return none;
	}

	const uses = invite.uses!;
	const last = Number(state.last_uses || 0);
	if (uses <= last) {
		await seen();
		return none;
	}
	const moved = await db
		.prepare(
			`UPDATE listing_invite_state SET last_uses = ?, checked_at = datetime('now')
			 WHERE guild_id = ? AND code = ? AND last_uses = ?`
		)
		.bind(uses, guildId, invite.code, last)
		.run();
	if (!moved?.meta?.changes) return none;
	await db
		.prepare(
			`INSERT INTO listing_invite_joins (guild_id, day, joins) VALUES (?, ?, ?)
			 ON CONFLICT (guild_id, day) DO UPDATE SET joins = joins + excluded.joins`
		)
		.bind(guildId, day, uses - last)
		.run();
	return { added: uses - last };
}

/** Listed servers not checked for a while. Runs from the minute job. */
export async function sweepListingJoins(db: Db, botToken: string) {
	const summary = { checked: 0, added: 0, failed: 0 };
	const { results } = await db
		.prepare(
			`SELECT l.guild_id FROM guild_listings l
			 LEFT JOIN listing_invite_state s ON s.guild_id = l.guild_id
			 WHERE l.listed = 1
			   AND (s.checked_at IS NULL OR s.checked_at <= datetime('now', ?))
			 ORDER BY s.checked_at LIMIT ?`
		)
		.bind(`-${CHECK_EVERY_MINUTES} minutes`, SWEEP_BATCH)
		.all();
	for (const row of results ?? []) {
		try {
			summary.added += (await syncListingJoins(db, botToken, String(row.guild_id))).added;
			summary.checked += 1;
		} catch (error) {
			summary.failed += 1;
			log.warn(`[ListingStats] ${row.guild_id}: ${(error as Error).message}`);
		}
	}
	return summary;
}

/** One server's listing numbers over the last `days` UTC days. */
export async function listingStats(db: Db, guildId: string, days: number, now = new Date()) {
	const since = utcDay(new Date(now.getTime() - (days - 1) * 86_400_000));
	const [listing, live, state, mine, joined] = await Promise.all([
		db.prepare('SELECT listed FROM guild_listings WHERE guild_id = ?').bind(guildId).first(),
		isInBrowser(db, guildId),
		db
			.prepare('SELECT code, counted_since FROM listing_invite_state WHERE guild_id = ?')
			.bind(guildId)
			.first(),
		db
			.prepare(
				`SELECT day, impressions, views, ${countedClicks()} AS joins FROM site_listing_daily
				 WHERE guild_id = ? AND day >= ?`
			)
			.bind(guildId, since)
			.all(),
		db
			.prepare('SELECT day, joins FROM listing_invite_joins WHERE guild_id = ? AND day >= ?')
			.bind(guildId, since)
			.all(),
	]);
	const byDay = new Map<string, any>((mine.results ?? []).map((r: any) => [r.day, r]));
	const joinsBy = new Map<string, number>(
		(joined.results ?? []).map((r: any) => [r.day, Number(r.joins)])
	);
	const series = Array.from({ length: days }, (_, i) => {
		const day = utcDay(new Date(now.getTime() - (days - 1 - i) * 86_400_000));
		const r = byDay.get(day);
		return {
			date: day,
			impressions: Number(r?.impressions || 0),
			views: Number(r?.views || 0),
			clicks: Number(r?.joins || 0),
			joined: joinsBy.get(day) ?? 0,
		};
	});
	const sum = (k: 'impressions' | 'views' | 'clicks' | 'joined') =>
		series.reduce((total, d) => total + d[k], 0);
	return {
		listed: Boolean(listing?.listed),
		live,
		counting: Boolean(state?.code),
		countedSince: (state?.counted_since as string) ?? null,
		clicksFrom: JOIN_CLICKS_FROM,
		totals: {
			impressions: sum('impressions'),
			views: sum('views'),
			// No counted day in the range: unknown, not zero.
			clicks: series.some((d) => d.date >= JOIN_CLICKS_FROM) ? sum('clicks') : null,
			joined: sum('joined'),
		},
		series,
	};
}
