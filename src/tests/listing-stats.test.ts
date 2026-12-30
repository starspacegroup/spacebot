import { describe, it, expect, vi, beforeEach } from 'vitest';
import fc from 'fast-check';
import { d1 } from './helpers/d1-sqlite.js';
import { listingStats, syncListingJoins, sweepListingJoins } from '$lib/server/listing-stats.js';

const G = '111111111111111111';
const OTHER = '222222222222222222';
const discord = vi.hoisted(() => ({ uses: {} as Record<string, number>, fail: false }));
vi.mock('$lib/discord/invites.js', () => ({
	listBotInvites: async () =>
		discord.fail
			? { ok: false }
			: {
					ok: true,
					value: Object.entries(discord.uses).map(([code, uses]) => ({ code, uses })),
				},
}));

const NOW = new Date('2026-12-28T12:00:00Z');
let db: ReturnType<typeof d1>;
const use = (code: string, guild = G) =>
	db.raw.exec(`INSERT INTO guild_listings (guild_id, listed, invite_url)
		VALUES ('${guild}', 1, 'https://discord.gg/${code}')
		ON CONFLICT (guild_id) DO UPDATE SET invite_url = excluded.invite_url`);
const sync = () => syncListingJoins(db, 't', G, NOW);
const joined = async () => (await listingStats(db, G, 7, NOW)).totals.joined;

beforeEach(() => {
	db = d1([
		'migrations/0022_guild_metadata.sql',
		'migrations/0059_public_server_listings.sql',
		'migrations/0133_listing_joins.sql',
	]);
	db.raw.exec(`CREATE TABLE site_listing_daily (day TEXT, guild_id TEXT,
		impressions INTEGER, views INTEGER, joins INTEGER)`);
	discord.uses = {};
	discord.fail = false;
});

describe('listing join counting', () => {
	it('starts from the invite count and adds only the rise', async () => {
		use('ours');
		discord.uses = { ours: 5 };
		await sync();
		expect(await joined()).toBe(0);
		discord.uses = { ours: 8 };
		await sync();
		await sync();
		expect(await joined()).toBe(3);
	});

	it('does not count a link the bot did not make', async () => {
		use('byhand');
		await sync();
		const s = await listingStats(db, G, 7, NOW);
		expect(s).toMatchObject({ counting: false, countedSince: null, listed: true });
	});

	it('keeps its count when Discord will not answer', async () => {
		use('ours');
		discord.uses = { ours: 1 };
		await sync();
		discord.fail = true;
		await sync();
		discord.fail = false;
		discord.uses = { ours: 4 };
		await sync();
		expect(await joined()).toBe(3);
	});

	it('two reads at once count a person once', async () => {
		use('ours');
		discord.uses = { ours: 0 };
		await sync();
		discord.uses = { ours: 2 };
		await Promise.all([sync(), sync()]);
		expect(await joined()).toBe(2);
	});

	it('a late first read does not move the count back', async () => {
		use('ours');
		discord.uses = { ours: 9 };
		await sync();
		// A read that saw no state yet, arriving late with an older count.
		const late = {
			...db,
			prepare: (sql: string) =>
				sql.startsWith('SELECT * FROM listing_invite_state')
					? { bind: () => ({ first: async () => null }) }
					: db.prepare(sql),
		};
		discord.uses = { ours: 2 };
		await syncListingJoins(late, 't', G, NOW);
		discord.uses = { ours: 9 };
		await sync();
		expect(await joined()).toBe(0);
	});

	it('property: joins equal the total rise of the invite, however often it is read', async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(fc.nat(5), { maxLength: 8 }), async (rises) => {
				db.raw.exec('DELETE FROM listing_invite_state; DELETE FROM listing_invite_joins');
				use('ours');
				let uses = 3;
				discord.uses = { ours: uses };
				await sync();
				for (const rise of rises) {
					discord.uses = { ours: (uses += rise) };
					await sync();
					await sync();
				}
				expect(await joined()).toBe(uses - 3);
			})
		);
	});

	it('shows one server only its own numbers', async () => {
		db.raw.exec(`INSERT INTO site_listing_daily VALUES
			('2026-12-28', '${G}', 4, 2, 7), ('2026-12-31', '${G}', 0, 0, 1), ('2026-12-28', '${OTHER}', 90, 90, 90);
			INSERT INTO listing_invite_joins VALUES ('${OTHER}', '2026-12-28', 7)`);
		const s = await listingStats(db, G, 7, new Date('2027-01-02T12:00:00Z'));
		expect(s.totals).toEqual({ impressions: 4, views: 2, clicks: 1, joined: 0 });
		expect(s.series).toHaveLength(7);
		expect(s.listed).toBe(false);
		// A range with no counted day has no click total.
		const before = await listingStats(db, G, 7, NOW);
		expect(before.totals.clicks).toBeNull();
	});

	it('says live only when the public list shows the server', async () => {
		const live = async () => (await listingStats(db, G, 7, NOW)).live;
		use('ours');
		expect(await live()).toBe(false); // no guild details
		db.raw.exec(`INSERT INTO guild_metadata (guild_id, name, fetched_at)
			VALUES ('${G}', 'A', datetime('now'))`);
		for (const status of ['approved', 'pending', 'rejected']) {
			db.raw.exec(`UPDATE guild_listings SET review_status = '${status}'`);
			expect(await live()).toBe(status === 'approved');
		}
		db.raw.exec(`UPDATE guild_listings SET review_status = 'approved'`);
		db.raw.exec(`UPDATE guild_metadata SET fetched_at = datetime('now', '-60 days')`);
		expect(await live()).toBe(false);
	});

	it('sweeps a listed server once per interval', async () => {
		use('ours');
		discord.uses = { ours: 1 };
		expect((await sweepListingJoins(db, 't')).checked).toBe(1);
		expect((await sweepListingJoins(db, 't')).checked).toBe(0);
	});
});
