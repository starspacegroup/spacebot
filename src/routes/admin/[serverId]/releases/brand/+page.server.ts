/**
 * The Release Rooms brand editor: the server's colours, font, images and the scenes (intro, main,
 * outro) the recorded video is drawn with. The contract is docs/release-brand-spec.md.
 * Every action asks again whether the caller administers the server: actions are separate POSTs.
 */
import { fail } from '@sveltejs/kit';
import {
	deleteAsset,
	getBrand,
	hasBrand,
	insertAsset,
	listAssets,
	resetBrand,
	saveBrand,
} from '$lib/db/brand.js';
import {
	ASSET_LIMITS,
	BRAND_LIMITS,
	checkAssetBytes,
	cleanAssetName,
	isId,
	toBase64,
	validateAssetUpload,
	type AssetError,
} from '$lib/releases/brand.js';
import { requireFullAdmin, tokenAdminGuard as releaseAdminGuard } from '$lib/server/token-admin.js';
import { discordFor } from '$lib/server/shiritori-api.js';

export async function load(event: any) {
	const { db, guild } = await releaseAdminGuard(event);
	const serverId = event.params.serverId;
	const [brand, saved, assets] = await Promise.all([
		getBrand(db, serverId),
		hasBrand(db, serverId),
		listAssets(db, serverId),
	]);
	// A server that has not saved yet starts with its Discord name as the brand name.
	if (!brand.brand.name)
		brand.brand.name = String(guild?.name ?? '').slice(0, BRAND_LIMITS.nameLength);
	return {
		serverId,
		guild,
		brand,
		saved,
		assets,
		limits: { assets: ASSET_LIMITS.perServer, bytes: ASSET_LIMITS.bytes },
	};
}

const status = (error: AssetError) => (error === 'tooBig' ? 413 : 400);
const refuse = (code: string, httpStatus = 400) =>
	fail(httpStatus, { success: false, code, message: code });

/** Discord's own icon files (a_ marks an animated one; its first frame is used). */
const ICON_HASH = /^(a_)?[0-9a-f]{32}$/;

export const actions = {
	save: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied)
			return fail(denied.status, { success: false, code: 'denied', message: 'denied' });
		const db = event.platform?.env?.DB;
		const raw = (await event.request.formData()).get('spec');
		if (typeof raw !== 'string') return refuse('badSpec');
		if (raw.length > BRAND_LIMITS.specBytes) return refuse('tooBig', 413);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return refuse('badSpec');
		}
		const spec = await saveBrand(db, event.params.serverId, parsed);
		return { success: true, message: 'Saved.', spec };
	},

	reset: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied)
			return fail(denied.status, { success: false, code: 'denied', message: 'denied' });
		const db = event.platform?.env?.DB;
		await resetBrand(db, event.params.serverId);
		return {
			success: true,
			message: 'Reset.',
			spec: await getBrand(db, event.params.serverId),
		};
	},

	uploadAsset: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied)
			return fail(denied.status, { success: false, code: 'denied', message: 'denied' });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		const checked = validateAssetUpload({
			name: String(fd.get('name') ?? ''),
			// Length is checked inside, before anything is decoded.
			data: String(fd.get('data') ?? ''),
			claimedMime: fd.get('mime') ? String(fd.get('mime')) : null,
		});
		if (checked.ok === false) return refuse(checked.error, status(checked.error));
		const stored = await insertAsset(db, event.params.serverId, checked);
		if (stored.ok === false) return refuse(stored.error);
		return { success: true, message: 'Uploaded.', asset: stored.asset };
	},

	deleteAsset: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied)
			return fail(denied.status, { success: false, code: 'denied', message: 'denied' });
		const db = event.platform?.env?.DB;
		const id = String((await event.request.formData()).get('id') ?? '');
		if (!isId(id) || !(await deleteAsset(db, event.params.serverId, id)))
			return refuse('notFound', 404);
		return { success: true, message: 'Deleted.', id };
	},

	/** Copy the Discord server icon into the library (fetched here, never by the browser). */
	importIcon: async (event: any) => {
		const denied = await requireFullAdmin(event);
		if (denied)
			return fail(denied.status, { success: false, code: 'denied', message: 'denied' });
		const db = event.platform?.env?.DB;
		const serverId = event.params.serverId;
		const rest = discordFor(event.platform);
		if (!rest) return refuse('unavailable', 503);
		let hash: unknown;
		try {
			hash = (await rest.guilds.fetch(serverId))?.icon;
		} catch {
			return refuse('unavailable', 502);
		}
		if (typeof hash !== 'string' || !ICON_HASH.test(hash)) return refuse('noIcon');
		const existing = (await listAssets(db, serverId)).find((a) => a.name === 'Server icon');
		if (existing) return refuse('iconExists');
		let bytes: Uint8Array;
		try {
			const res = await fetch(
				`https://cdn.discordapp.com/icons/${serverId}/${hash}.png?size=512`
			);
			if (!res.ok) return refuse('unavailable', 502);
			if (Number(res.headers.get('content-length') ?? 0) > ASSET_LIMITS.bytes)
				return refuse('tooBig', 413);
			bytes = new Uint8Array(await res.arrayBuffer());
		} catch {
			return refuse('unavailable', 502);
		}
		const checked = checkAssetBytes(bytes);
		if (checked.ok === false) return refuse(checked.error, status(checked.error));
		const stored = await insertAsset(db, serverId, {
			ok: true,
			name: cleanAssetName('Server icon'),
			mime: checked.mime,
			bytes: checked.bytes,
			width: checked.width,
			height: checked.height,
			data: toBase64(bytes),
		});
		if (stored.ok === false) return refuse(stored.error);
		return { success: true, message: 'Imported.', asset: stored.asset };
	},
};
