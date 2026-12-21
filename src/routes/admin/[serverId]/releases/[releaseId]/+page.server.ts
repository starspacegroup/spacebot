import { fail, redirect } from '@sveltejs/kit';
import { listAgents, listArtifacts, listEvents } from '$lib/db/recorder.js';
import {
	addVersion,
	audit,
	countSignatures,
	deleteRelease,
	getRelease,
	getSettings,
	listAudit,
	listInvites,
	listRooms,
	listSessions,
	listSignatures,
	listVersions,
	removeInvite,
	setRooms,
	updateRelease,
} from '$lib/db/releases.js';
import {
	FIELD_DEFS,
	LANGUAGES,
	LIMITS,
	RECORD_OUTPUTS,
	checkVersionText,
} from '$lib/releases/engine.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { memberNames } from '$lib/server/token-admin.js';
import {
	applyGate,
	inviteGuest,
	postPanel,
	removeGate,
	revokeFor,
} from '$lib/server/release-service.js';
import {
	pickerData,
	readReleaseForm,
	releaseAdminGuard,
	requireFullAdmin,
	requireRecords,
	redactSignature,
	requireReleases,
} from '$lib/server/release-admin.js';

async function ctxFor(event: any) {
	const db = event.platform?.env?.DB;
	const token = getEnv('DISCORD_BOT_TOKEN', event.platform);
	if (!db || !token) return null;
	return { db, rest: createDiscordRestClient(token), origin: event.url.origin };
}

async function gate(event: any) {
	const denied = await requireReleases(event);
	if (denied) return { error: fail(denied.status, { success: false, message: denied.message }) };
	const db = event.platform?.env?.DB;
	const release = await getRelease(db, event.params.serverId, Number(event.params.releaseId));
	if (!release) return { error: fail(404, { success: false, message: 'Release not found.' }) };
	return { db, release, userId: event.cookies.get('discord_user_id') as string };
}

export async function load(event: any) {
	const { db, guild } = await releaseAdminGuard(event);
	const serverId = event.params.serverId;
	const release = await getRelease(db, serverId, Number(event.params.releaseId));
	if (!release) throw redirect(302, `/admin/${serverId}/releases`);
	// Signer IPs, typed names and answers are the signed records: they need the records role.
	const canRecords = (await requireRecords(event)) === null;
	const [
		settings,
		versions,
		rooms,
		signatures,
		invites,
		sessions,
		agents,
		audit,
		pickers,
		total,
	] = await Promise.all([
		getSettings(db, serverId),
		listVersions(db, release.id),
		listRooms(db, release.id),
		listSignatures(db, release.id, { limit: 100 }),
		listInvites(db, release.id),
		listSessions(db, release.id, 10),
		listAgents(db, serverId),
		listAudit(db, serverId, 30, release.id),
		pickerData(db, serverId),
		countSignatures(db, release.id),
	]);
	const names = await memberNames(db, serverId, [
		...signatures.map((s) => s.userId),
		...invites.map((i) => i.userId),
		...audit.flatMap((a) => [a.userId ?? '', a.actorId ?? '']).filter(Boolean),
	]);
	const recent = sessions[0];
	return {
		serverId,
		guild,
		release,
		featureOn: settings.enabled,
		versions: versions.map((v) => ({
			id: v.id,
			version: v.version,
			createdAt: v.createdAt,
			text: v.text,
			clauses: v.clauses,
		})),
		rooms,
		canRecords,
		signatures: signatures.map((s) => ({
			...(canRecords ? s : redactSignature(s)),
			name: names.get(s.userId) ?? s.userId,
		})),
		totalSignatures: total,
		invites: invites.map((i) => ({ ...i, name: names.get(i.userId) ?? i.userId })),
		sessions,
		sessionDetail: recent
			? {
					events: await listEvents(db, recent.id, 50),
					artifacts: await listArtifacts(db, recent.id),
				}
			: null,
		agents,
		audit: audit.map((a) => ({
			...a,
			name: a.userId ? (names.get(a.userId) ?? a.userId) : null,
		})),
		pickers,
		options: {
			fields: Object.entries(FIELD_DEFS).map(([key, d]) => ({ key, label: d.label })),
			languages: LANGUAGES,
			outputs: RECORD_OUTPUTS,
		},
		limits: { rooms: LIMITS.rooms, textLength: LIMITS.textLength },
	};
}

export const actions = {
	save: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const parsed: any = readReleaseForm(await event.request.formData());
		if (!parsed.ok) return fail(400, { success: false, message: parsed.errors.join(' ') });
		const res: any = await updateRelease(
			g.db,
			event.params.serverId,
			g.release.id,
			parsed.value
		);
		if (res && res.ok === false) return fail(400, { success: false, message: res.error });
		await audit(g.db, {
			guildId: event.params.serverId,
			releaseId: g.release.id,
			actorId: g.userId,
			action: 'release_saved',
		});
		return { success: true, message: 'Saved.' };
	},

	text: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const fd = await event.request.formData();
		const clauses = String(fd.get('clauses') ?? '');
		const checked: any = checkVersionText({ text: fd.get('text'), clauses });
		if (!checked.ok) return fail(400, { success: false, message: checked.errors.join(' ') });
		const out = await addVersion(g.db, g.release, checked.value, g.userId);
		return {
			success: true,
			message: out.created
				? `Saved as version ${out.version.version}. Everyone who needs to will have to sign it again.`
				: 'Nothing changed.',
		};
	},

	rooms: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = await ctxFor(event);
		if (!ctx) return fail(503, { success: false, message: 'The bot is not set up.' });
		const fd = await event.request.formData();
		const next = (['main', 'green', 'screening'] as const)
			.flatMap((kind) =>
				fd.getAll(`room_${kind}`).map((id) => ({ channelId: String(id), kind }))
			)
			.filter((r) => r.channelId);
		const before = (await listRooms(g.db, g.release.id)).map((r) => r.channelId);
		const set = await setRooms(g.db, g.release, next);
		if (!set.ok)
			return fail(400, { success: false, message: (set as { error: string }).error });
		try {
			const gone = before.filter((id) => !next.some((r) => r.channelId === id));
			if (gone.length) await removeGate(ctx, g.release, gone);
			const fresh = await getRelease(g.db, event.params.serverId, g.release.id);
			if (fresh && fresh.enabled) await applyGate(ctx, fresh);
		} catch (error) {
			return fail(502, {
				success: false,
				message: `Saved, but I could not change the channel permissions: ${(error as Error).message}. Give me Manage Roles and Manage Channels, and put my role above the ones I make.`,
			});
		}
		return { success: true, message: 'Rooms saved and locked.' };
	},

	panel: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = await ctxFor(event);
		if (!ctx) return fail(503, { success: false, message: 'The bot is not set up.' });
		const channelId = String((await event.request.formData()).get('channelId') ?? '');
		if (!/^\d{17,20}$/.test(channelId))
			return fail(400, { success: false, message: 'Pick a channel.' });
		try {
			await postPanel(ctx, g.release, channelId);
		} catch (error) {
			return fail(502, {
				success: false,
				message: `I could not post there: ${(error as Error).message}`,
			});
		}
		return { success: true, message: 'Posted.' };
	},

	revoke: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = await ctxFor(event);
		if (!ctx) return fail(503, { success: false, message: 'The bot is not set up.' });
		const fd = await event.request.formData();
		const done = await revokeFor(
			ctx,
			g.release,
			String(fd.get('userId')),
			g.userId,
			String(fd.get('reason') ?? '').slice(0, 200) || null
		);
		return done
			? { success: true, message: 'Revoked.' }
			: fail(404, { success: false, message: 'No active signature.' });
	},

	invite: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = await ctxFor(event);
		if (!ctx) return fail(503, { success: false, message: 'The bot is not set up.' });
		const userId = String((await event.request.formData()).get('userId') ?? '').trim();
		if (!/^\d{17,20}$/.test(userId))
			return fail(400, { success: false, message: 'Paste a Discord user id.' });
		const res = await inviteGuest(ctx, g.release, userId, g.userId);
		return res.ok
			? { success: true, message: 'Invited.' }
			: fail(400, { success: false, message: (res as { error: string }).error });
	},

	uninvite: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		await removeInvite(
			g.db,
			g.release.id,
			String((await event.request.formData()).get('userId'))
		);
		return { success: true, message: 'Invite removed.' };
	},

	delete: async (event: any) => {
		// Deleting a release deletes its signatures: that is the server's evidence, so a role
		// that only manages releases cannot do it.
		const full = await requireFullAdmin(event);
		if (full) return fail(full.status, { success: false, message: full.message });
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = await ctxFor(event);
		if (ctx) {
			try {
				await removeGate(
					ctx,
					g.release,
					(await listRooms(g.db, g.release.id)).map((r) => r.channelId)
				);
			} catch {
				// The rooms are being forgotten either way.
			}
		}
		await deleteRelease(g.db, event.params.serverId, g.release.id);
		throw redirect(303, `/admin/${event.params.serverId}/releases`);
	},
};
