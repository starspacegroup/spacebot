/** A brand image for the editor's preview. Only an administrator of that server, or a role it picked for Release Rooms, may read it. */
import { json } from '@sveltejs/kit';
import { getAsset } from '$lib/db/brand.js';
import { imageResponse } from '$lib/server/brand-image.js';
import { requireReleases } from '$lib/server/release-admin.js';
import { isId } from '$lib/releases/brand.js';

export async function GET({ params, cookies, platform }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	if (!/^\d{17,20}$/.test(params.guildId) || !isId(params.assetId))
		return json({ error: 'Not found' }, { status: 404 });
	const denied = await requireReleases({
		cookies,
		platform,
		params: { serverId: params.guildId },
	});
	if (denied) return json({ error: denied.message }, { status: denied.status });
	const asset = await getAsset(db, params.guildId, params.assetId);
	if (!asset) return json({ error: 'Not found' }, { status: 404 });
	return imageResponse(asset, 'private, max-age=300');
}
