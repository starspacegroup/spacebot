/**
 * Release Rooms branding: the saved BrandSpec and the uploaded images (assets). Everything here
 * is scoped to one server: an asset id from another server is simply not found. The rules for
 * what a spec or an image may be are in src/lib/releases/brand.ts.
 */
import {
	ASSET_LIMITS,
	assetRefs,
	clearAssetRefs,
	defaultBrand,
	newAssetId,
	normalizeBrand,
	type AssetMime,
	type BrandSpec,
	type ValidAsset,
} from '../releases/brand.js';
import { nowSeconds } from './releases.js';

export type AssetInfo = {
	id: string;
	name: string;
	mime: AssetMime;
	bytes: number;
	width: number;
	height: number;
	createdAt: number;
};
export type AssetRow = AssetInfo & { data: string };

const toInfo = (r: any): AssetInfo => ({
	id: String(r.id),
	name: String(r.name),
	mime: r.mime,
	bytes: Number(r.bytes),
	width: Number(r.width),
	height: Number(r.height),
	createdAt: Number(r.created_at),
});

const INFO_COLUMNS = 'id, name, mime, bytes, width, height, created_at';

/** The saved brand, normalised. A server that never saved one gets the defaults. */
export async function getBrand(db: any, guildId: string): Promise<BrandSpec> {
	const row = await db
		.prepare('SELECT spec FROM release_brand WHERE guild_id = ?')
		.bind(guildId)
		.first();
	if (!row) return defaultBrand();
	try {
		return normalizeBrand(JSON.parse(String(row.spec)));
	} catch {
		return defaultBrand();
	}
}

/** Has this server saved a brand (as opposed to getting the defaults)? */
export async function hasBrand(db: any, guildId: string): Promise<boolean> {
	return !!(await db
		.prepare('SELECT 1 AS x FROM release_brand WHERE guild_id = ?')
		.bind(guildId)
		.first());
}

/**
 * Save a brand. The input is normalised first, and any asset it names that is not this server's
 * is set to null, so a spec can never point at someone else's image. Returns what was stored.
 */
export async function saveBrand(
	db: any,
	guildId: string,
	input: unknown,
	now = nowSeconds()
): Promise<BrandSpec> {
	const spec = normalizeBrand(input);
	const mine = new Set((await listAssets(db, guildId)).map((a) => a.id));
	const clean = clearAssetRefs(spec, (id) => !mine.has(id));
	await db
		.prepare(
			`INSERT INTO release_brand (guild_id, spec, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET spec = excluded.spec, updated_at = excluded.updated_at`
		)
		.bind(guildId, JSON.stringify(clean), now)
		.run();
	return clean;
}

/** Back to the defaults. The image library is kept. */
export async function resetBrand(db: any, guildId: string): Promise<void> {
	await db.prepare('DELETE FROM release_brand WHERE guild_id = ?').bind(guildId).run();
}

export async function listAssets(db: any, guildId: string): Promise<AssetInfo[]> {
	const { results } = await db
		.prepare(
			`SELECT ${INFO_COLUMNS} FROM release_assets WHERE guild_id = ? ORDER BY created_at, id`
		)
		.bind(guildId)
		.all();
	return (results ?? []).map(toInfo);
}

export async function getAsset(
	db: any,
	guildId: string,
	assetId: string
): Promise<AssetRow | null> {
	const r = await db
		.prepare('SELECT * FROM release_assets WHERE guild_id = ? AND id = ?')
		.bind(guildId, assetId)
		.first();
	return r ? { ...toInfo(r), data: String(r.data) } : null;
}

/** Store a checked image. Fails (without storing) when the server already has 20. */
export async function insertAsset(
	db: any,
	guildId: string,
	asset: ValidAsset,
	now = nowSeconds()
): Promise<{ ok: true; asset: AssetInfo } | { ok: false; error: 'limit' }> {
	const n = await db
		.prepare('SELECT COUNT(*) AS n FROM release_assets WHERE guild_id = ?')
		.bind(guildId)
		.first();
	if (Number(n?.n ?? 0) >= ASSET_LIMITS.perServer) return { ok: false, error: 'limit' };
	const id = newAssetId();
	await db
		.prepare(
			`INSERT INTO release_assets (id, guild_id, name, mime, bytes, width, height, data, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			id,
			guildId,
			asset.name,
			asset.mime,
			asset.bytes,
			asset.width,
			asset.height,
			asset.data,
			now
		)
		.run();
	return {
		ok: true,
		asset: {
			id,
			name: asset.name,
			mime: asset.mime,
			bytes: asset.bytes,
			width: asset.width,
			height: asset.height,
			createdAt: now,
		},
	};
}

/**
 * Delete an image and, in the same batch, clear every place the saved brand uses it (the logo,
 * the background image, image layers), so nothing is left pointing at a file that is gone.
 * False when the server has no such image.
 */
export async function deleteAsset(db: any, guildId: string, assetId: string): Promise<boolean> {
	const asset = await db
		.prepare('SELECT id FROM release_assets WHERE guild_id = ? AND id = ?')
		.bind(guildId, assetId)
		.first();
	if (!asset) return false;
	const statements = [
		db
			.prepare('DELETE FROM release_assets WHERE guild_id = ? AND id = ?')
			.bind(guildId, assetId),
	];
	if (await hasBrand(db, guildId)) {
		const spec = await getBrand(db, guildId);
		if (assetRefs(spec).includes(assetId))
			statements.push(
				db
					.prepare('UPDATE release_brand SET spec = ?, updated_at = ? WHERE guild_id = ?')
					.bind(
						JSON.stringify(clearAssetRefs(spec, (id) => id === assetId)),
						nowSeconds(),
						guildId
					)
			);
	}
	await db.batch(statements);
	return true;
}

/** The agent's view of a server's brand: the spec and the list of images it names (or has). */
export async function brandForAgent(db: any, guildId: string) {
	const [spec, assets] = await Promise.all([getBrand(db, guildId), listAssets(db, guildId)]);
	return { spec, assets };
}
