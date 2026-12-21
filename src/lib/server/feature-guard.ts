/**
 * Page and download guards for a section the server can open to roles (releases, contracts,
 * signed records). The rule is `resolveFeatures` (dafny/FeatureAccess.dfy): the owner,
 * Administrators and superadmins always pass; Manage Server alone does not; a role the server
 * picked on Settings passes for its own feature only.
 *
 * Server-level settings (Release Rooms branding, the YouTube link, tokens, billing) do NOT use
 * these: they stay with full administrators (`requireFullAdmin` in token-admin.ts).
 */
import { redirect } from '@sveltejs/kit';
import { resolveFeatures, type Feature } from './feature-access.js';

/** Null when the signed-in member may use `feature` in `params.serverId`, else the failure. */
export async function requireFeature(
	{ cookies, platform, params }: any,
	feature: Feature
): Promise<{ status: number; message: string } | null> {
	if (!cookies.get('discord_user_id')) return { status: 401, message: 'Not signed in.' };
	if (!/^\d{17,20}$/.test(String(params?.serverId)))
		return { status: 404, message: 'Not found.' };
	const have = await resolveFeatures({ guildId: params.serverId, cookies, platform });
	if (have[feature]) return null;
	return { status: 403, message: 'Your role does not allow this here.' };
}

/** Like `tokenAdminGuard` for a page load: sends anyone without the feature away. */
export async function featurePageGuard(event: any, feature: Feature) {
	const { cookies, platform, params, parent } = event;
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, '/login');
	const denied = await requireFeature(event, feature);
	if (denied) throw redirect(302, `/admin/${params.serverId}`);
	const parentData = await parent();
	const guild =
		(parentData.adminGuilds || []).find((g: any) => g.id === params.serverId) ??
		(parentData.memberGuilds || []).find((g: any) => g.id === params.serverId) ??
		null;
	return { db: platform?.env?.DB, userId, guild };
}
