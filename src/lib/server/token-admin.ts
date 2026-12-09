/** Shared by the token admin pages: who may open them, and reading the editor's form. */

import { redirect } from '@sveltejs/kit';
import { hasFullAdminPermission, verifyGuildAdmin } from '$lib/discord/guilds.js';
import { checkIsSuperAdmin } from '$lib/server/superadmin-guard.js';
import {
	LIMITS,
	checkRule,
	checkToken,
	type Checked,
	type Rule,
	type TokenSettings,
} from '$lib/tokens/engine.js';

/** Only full administrators of the server (or a superadmin) open the token pages. */
export async function tokenAdminGuard({ cookies, platform, parent, params }: any) {
	if (!/^\d{17,20}$/.test(params.serverId)) throw redirect(302, '/admin');
	const parentData = await parent();
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, '/login');
	const isSuperAdmin = checkIsSuperAdmin(userId, platform);
	const guild = (parentData.adminGuilds || []).find((g: any) => g.id === params.serverId);
	if (!isSuperAdmin && !guild) throw redirect(302, '/admin');
	if (!isSuperAdmin && !hasFullAdminPermission(guild))
		throw redirect(302, `/admin/${params.serverId}`);
	return { db: platform?.env?.DB, userId, guild };
}

const numberOrNull = (v: FormDataEntryValue | null) => {
	const s = String(v ?? '').trim();
	return s === '' ? null : Number(s);
};

/** The editor posts the token's fields plus the rules as one JSON string. */
export function parseTokenForm(fd: FormData): {
	settings: Checked<TokenSettings>;
	rules: Array<Omit<Rule, 'id'> & { id?: number }>;
	ruleErrors: string[];
} {
	const milestones = String(fd.get('milestones') ?? '')
		.split(/[\s,]+/)
		.filter(Boolean)
		.map(Number);
	const settings = checkToken({
		name: fd.get('name'),
		plural: fd.get('plural'),
		emoji: fd.get('emoji'),
		description: fd.get('description'),
		enabled: fd.get('enabled') === 'on',
		maxBalance: numberOrNull(fd.get('maxBalance')),
		announceMode: fd.get('announceMode') || 'off',
		announceChannelId: fd.get('announceChannelId') || null,
		milestones: milestones.some((n) => !Number.isFinite(n)) ? [NaN] : milestones,
		announceText: fd.get('announceText'),
		dmMember: fd.get('dmMember') === 'on',
	});
	let raw: any[] = [];
	try {
		const parsed = JSON.parse(String(fd.get('rules') ?? '[]'));
		raw = Array.isArray(parsed) ? parsed : [];
	} catch {
		return { settings, rules: [], ruleErrors: ['rules'] };
	}
	const rules: Array<Omit<Rule, 'id'> & { id?: number }> = [];
	const ruleErrors: string[] = [];
	if (raw.length > LIMITS.rulesPerToken) ruleErrors.push('tooMany');
	raw.slice(0, LIMITS.rulesPerToken).forEach((r, i) => {
		const checked = checkRule(r);
		if (!checked.ok) ruleErrors.push(`rule ${i + 1}: ${checked.errors.join(', ')}`);
		else rules.push({ ...checked.value, id: Number.isInteger(r?.id) ? r.id : undefined });
	});
	return { settings, rules, ruleErrors };
}

/** Names for a handful of ids, from the member cache (id when unknown). */
export async function memberNames(db: any, guildId: string, ids: string[]) {
	const out = new Map<string, string>();
	const unique = [...new Set(ids)].slice(0, 90);
	if (!db || !unique.length) return out;
	try {
		const marks = unique.map(() => '?').join(',');
		const { results } = await db
			.prepare(
				`SELECT user_id, COALESCE(NULLIF(nickname, ''), NULLIF(global_name, ''), username) AS name
				 FROM guild_members_cache WHERE guild_id = ? AND user_id IN (${marks})`
			)
			.bind(guildId, ...unique)
			.all();
		for (const r of results || []) out.set(String(r.user_id), String(r.name));
	} catch {
		// names are a nicety: ids are shown instead
	}
	return out;
}

/**
 * Actions are separate POSTs. The hook lets in anyone with Manage Server; tokens are for full
 * administrators (the page already sends everyone else away), so every action asks again.
 * Returns null when allowed, else the failure to return.
 */
export async function requireFullAdmin({ cookies, platform, params }: any) {
	const userId = cookies.get('discord_user_id');
	if (!userId) return { status: 401, message: 'Not signed in.' };
	if (checkIsSuperAdmin(userId, platform)) return null;
	const check = await verifyGuildAdmin(
		params.serverId,
		cookies.get('discord_access_token'),
		cookies
	);
	if (check?.authorized && hasFullAdminPermission(check.guild)) return null;
	return { status: 403, message: 'Only a server administrator can change tokens.' };
}
