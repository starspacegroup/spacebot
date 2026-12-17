/**
 * The web page where a member signs a release. Login is Discord's: the signature belongs to the
 * verified account, and the member's roles are read from Discord here, never from the form.
 */
import { fail, redirect } from '@sveltejs/kit';
import {
	activeSignature,
	getRelease,
	getSettings,
	latestVersion,
	liveSession,
} from '$lib/db/releases.js';
import { FIELD_DEFS, fillVariables } from '$lib/releases/engine.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { mayMemberSign, signRelease } from '$lib/server/release-service.js';
import { signatureCounts } from '$lib/server/release-gate.js';
import { ECONSENT_CHECKBOX } from '$lib/releases/record.js';

async function context(event: any) {
	const { params, cookies, platform, url } = event;
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, `/login?return_to=${encodeURIComponent(url.pathname)}`);
	const db = platform?.env?.DB;
	const token = getEnv('DISCORD_BOT_TOKEN', platform);
	if (!db || !token || !/^\d{17,20}$/.test(params.guildId))
		return { problem: 'unavailable' as const };
	const settings = await getSettings(db, params.guildId);
	const release = await getRelease(db, params.guildId, Number(params.releaseId));
	if (!settings.enabled || !release || !release.enabled || release.signWhere === 'discord')
		return { problem: 'closed' as const };
	const rest = createDiscordRestClient(token);
	let roleIds: string[] = [];
	let guildName = 'this server';
	let displayName = 'you';
	let username = '';
	try {
		const member: any = await rest.members.fetch(params.guildId, userId);
		roleIds = (member?.roles ?? []).map(String);
		displayName =
			member?.nick || member?.user?.global_name || member?.user?.username || displayName;
		username = String(member?.user?.username ?? '');
		const g: any = await rest.guilds.fetch(params.guildId);
		guildName = g?.name ?? guildName;
	} catch (error: any) {
		if (error?.status === 404) return { problem: 'notMember' as const };
		return { problem: 'unavailable' as const };
	}
	return {
		db,
		release,
		userId,
		rest,
		roleIds,
		guildName,
		displayName,
		username,
		origin: url.origin,
	};
}

export async function load(event: any) {
	const c: any = await context(event);
	if (c.problem) return { problem: c.problem as string };
	const latest = await latestVersion(c.db, c.release.id);
	if (!latest) return { problem: 'closed' };
	const may = await mayMemberSign(c, c.release, c.userId, c.roleIds);
	const sig = await activeSignature(c.db, c.release.id, c.userId);
	const live = await liveSession(c.db, c.release.id);
	const signed =
		!!sig &&
		signatureCounts(
			sig,
			c.release,
			latest.version,
			live?.startedAt ?? null,
			Math.floor(Date.now() / 1000)
		);
	return {
		problem: null,
		name: c.release.name,
		guildName: c.guildName,
		text: fillVariables(latest.text, {
			'server.name': c.guildName,
			'user.name': c.displayName,
			date: new Date().toISOString().slice(0, 10),
			'release.name': c.release.name,
		}),
		clauses: latest.clauses,
		versionId: latest.id,
		method: c.release.signMethod,
		fields: c.release.fields.map((f: any) => ({
			key: f.key,
			required: f.required,
			label: FIELD_DEFS[f.key as keyof typeof FIELD_DEFS].label,
			multiline: FIELD_DEFS[f.key as keyof typeof FIELD_DEFS].style === 2,
		})),
		displayName: c.displayName,
		blocked: may.ok ? null : (may as { error: string }).error,
		signed,
		signedAt: sig?.signedAt ?? null,
		recordingNotice: c.release.coversRecording ? c.release.recordingNotice : null,
		counterparty: c.release.counterparty,
		governingLaw: c.release.governingLaw,
		captureNetwork: c.release.captureNetwork,
		econsentText: ECONSENT_CHECKBOX,
		recordUrl: `/sign/${c.release.guildId}/${c.release.id}/record`,
	};
}

export const actions = {
	sign: async (event: any) => {
		const c: any = await context(event);
		if (c.problem) return fail(400, { success: false, message: 'This release is not open.' });
		const fd = await event.request.formData();
		const fields: Record<string, string> = {};
		for (const f of c.release.fields) fields[f.key] = String(fd.get(`f_${f.key}`) ?? '');
		const latest = await latestVersion(c.db, c.release.id);
		const res = await signRelease(
			c,
			c.release,
			c.userId,
			c.roleIds,
			{ name: String(fd.get('name') ?? ''), fields, ticks: fd.getAll('tick').map(Number) },
			'web',
			Number(fd.get('versionId')),
			latest
				? {
						renderedText: fillVariables(latest.text, {
							'server.name': c.guildName,
							'user.name': c.displayName,
							date: new Date().toISOString().slice(0, 10),
							'release.name': c.release.name,
						}),
						username: c.username || null,
						displayName: c.displayName,
						econsent: fd.get('econsent') === 'on' ? 'checkbox' : ('' as any),
						ip:
							event.request.headers.get('cf-connecting-ip') ??
							(() => {
								try {
									return event.getClientAddress();
								} catch {
									return null;
								}
							})(),
						userAgent: event.request.headers.get('user-agent'),
					}
				: undefined
		);
		if (!res.ok)
			return fail(400, { success: false, message: (res as { error: string }).error });
		return {
			success: true,
			message: (res as any).warning ?? 'Signed. You can close this page and join the room.',
		};
	},
};
