/**
 * Release Rooms, the part that acts: signing, the gate on the channels, the waiting rooms,
 * sessions, and the check run when someone joins a gated voice channel.
 *
 * Everything takes a `ctx` with the database and a Discord REST client, so a test can hand in a
 * fake of each. Who is let in is never decided here: it is decideAccess() in release-gate.ts, the
 * proved core. This file reads the facts, calls it, and carries out the answer.
 *
 * Fail shut: a lookup that fails means the member is not cleared, and a room whose gate could not
 * be set is reported rather than left open.
 */

import {
	activeSignature,
	addInvite,
	addSignature,
	addVersion,
	audit,
	clearAdmissions,
	decideAdmission,
	endSession,
	findGate,
	getAdmission,
	getSettings,
	hasInvite,
	latestVersion,
	listAdmissions,
	listReleases,
	listRooms,
	liveSession,
	markInviteUsed,
	markWaiting,
	nowSeconds,
	pruneSignatures,
	revokeSignature,
	setPanel,
	setReleaseRoles,
	startSession,
	type ReleaseSession,
	type ReleaseSettings,
	type ReleaseVersion,
	type Signature,
} from '../db/releases.js';
import { enqueueJob, getAgent } from '../db/recorder.js';
import {
	checkAnswers,
	excerpt,
	expiryFor,
	fillVariables,
	hashText,
	maySign,
	mustSign,
	signedContent,
	type Release,
} from '../releases/engine.js';
import { cleanEvidence, cleanIp } from '../releases/record.js';
import {
	decideAccess,
	signatureCounts,
	VERDICT_MESSAGE,
	type StageStatus,
} from './release-gate.js';
import { permissionsOf } from './moderation-gate.js';
import { log } from '../log.js';

export type Ctx = {
	db: any;
	rest: any;
	/** The site's origin, for links in DMs and buttons. */
	origin: string;
	now?: () => number;
};

const sec = (ctx: Ctx) => (ctx.now ? ctx.now() : nowSeconds());

const VIEW_CHANNEL = 1n << 10n;
const CONNECT = 1n << 20n;
const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;
const NO_MENTIONS = { parse: [] as string[] };

export const recordLink = (ctx: Pick<Ctx, 'origin'>, r: Pick<Release, 'id' | 'guildId'>) =>
	`${ctx.origin}/sign/${r.guildId}/${r.id}/record`;

export const signLink = (ctx: Pick<Ctx, 'origin'>, r: Pick<Release, 'id' | 'guildId'>) =>
	`${ctx.origin}/sign/${r.guildId}/${r.id}`;

// ---- Who is a host ----

type GuildFacts = {
	ownerId: string;
	roles: { id: string; permissions: string; position: number }[];
};
const factsCache = new WeakMap<object, Map<string, GuildFacts>>();

async function guildFacts(ctx: Ctx, guildId: string): Promise<GuildFacts | null> {
	let perCtx = factsCache.get(ctx);
	if (!perCtx) factsCache.set(ctx, (perCtx = new Map()));
	const hit = perCtx.get(guildId);
	if (hit) return hit;
	try {
		const g = await ctx.rest.guilds.fetch(guildId);
		const facts = {
			ownerId: String(g.owner_id ?? ''),
			roles: ((g.roles ?? []) as any[]).map((r) => ({
				id: String(r.id),
				permissions: String(r.permissions ?? '0'),
				position: Number(r.position) || 0,
			})),
		};
		perCtx.set(guildId, facts);
		return facts;
	} catch (error) {
		log.warn(`[Release] could not read roles for ${guildId}: ${(error as Error).message}`);
		return null;
	}
}

/** A host skips signing and the waiting rooms and may admit people and run sessions. */
export async function isHost(
	ctx: Ctx,
	settings: Pick<ReleaseSettings, 'hostRoleIds'>,
	guildId: string,
	userId: string,
	roleIds: string[],
	knownPermissions?: string | null
): Promise<boolean> {
	if (settings.hostRoleIds.some((r) => roleIds.includes(r))) return true;
	if (knownPermissions) {
		try {
			const bits = BigInt(knownPermissions);
			if ((bits & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n) return true;
		} catch {
			// A malformed value grants nothing.
		}
	}
	const facts = await guildFacts(ctx, guildId);
	if (!facts) return false;
	const bits = permissionsOf(userId, facts.ownerId, guildId, facts.roles, roleIds);
	return (bits & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n;
}

async function memberRoles(ctx: Ctx, guildId: string, userId: string): Promise<string[] | null> {
	try {
		const m = await ctx.rest.members.fetch(guildId, userId);
		return Array.isArray(m?.roles) ? m.roles.map(String) : [];
	} catch (error: any) {
		if (error?.status === 404) return null;
		throw error;
	}
}

// ---- Roles and channel gates ----

/** The roles this release needs, made on first use. */
export async function ensureRoles(ctx: Ctx, release: Release, rooms: { kind: string }[]) {
	const screeningOn = rooms.some((r) => r.kind === 'screening');
	const greenOn = rooms.some((r) => r.kind === 'green');
	const made: { signed?: string; approved?: string; admitted?: string } = {};
	const make = async (suffix: string) => {
		const role = await ctx.rest.roles.create(
			release.guildId,
			{
				name: `${release.name.slice(0, 60)} · ${suffix}`,
				permissions: '0',
				mentionable: false,
				hoist: false,
			},
			'Release Rooms'
		);
		return String(role.id);
	};
	if (!release.signedRoleId) made.signed = await make('signed');
	if (screeningOn && !release.approvedRoleId) made.approved = await make('approved');
	if ((screeningOn || greenOn) && release.admissionMode === 'manual' && !release.admittedRoleId)
		made.admitted = await make('on air');
	if (Object.keys(made).length) {
		await setReleaseRoles(ctx.db, release.id, made);
		release = {
			...release,
			signedRoleId: made.signed ?? release.signedRoleId,
			approvedRoleId: made.approved ?? release.approvedRoleId,
			admittedRoleId: made.admitted ?? release.admittedRoleId,
		};
	}
	return release;
}

/** The role whose members may connect to a room of this kind. */
export function unlockRole(
	release: Release,
	kind: 'main' | 'green' | 'screening',
	screeningOn: boolean,
	greenOn: boolean
): string | null {
	if (kind === 'screening') return release.signedRoleId;
	if (kind === 'green') return screeningOn ? release.approvedRoleId : release.signedRoleId;
	if ((screeningOn || greenOn) && release.admissionMode === 'manual')
		return release.admittedRoleId;
	return screeningOn ? release.approvedRoleId : release.signedRoleId;
}

type Overwrite = { id: string; type: number; allow: string; deny: string };

async function writeOverwrite(
	ctx: Ctx,
	channelId: string,
	existing: Overwrite[],
	id: string,
	type: number,
	change: { allow?: bigint; deny?: bigint; clearAllow?: bigint; clearDeny?: bigint }
) {
	const cur = existing.find((o) => o.id === id);
	let allow = BigInt(cur?.allow ?? '0');
	let deny = BigInt(cur?.deny ?? '0');
	allow = (allow | (change.allow ?? 0n)) & ~(change.clearAllow ?? 0n) & ~(change.deny ?? 0n);
	deny = (deny | (change.deny ?? 0n)) & ~(change.clearDeny ?? 0n) & ~(change.allow ?? 0n);
	if (allow === 0n && deny === 0n) {
		if (cur) await ctx.rest.channels.permissions(channelId).delete(id, 'Release Rooms');
		return;
	}
	await ctx.rest.channels
		.permissions(channelId)
		.set(id, { allow: String(allow), deny: String(deny), type }, 'Release Rooms');
}

/**
 * Close the release's channels to everyone and open them to the right role (and the hosts).
 * Only the View and Connect bits are touched; everything else on a channel is left as it is.
 */
export async function applyGate(ctx: Ctx, release: Release): Promise<Release> {
	const rooms = await listRooms(ctx.db, release.id);
	const settings = await getSettings(ctx.db, release.guildId);
	const ready = await ensureRoles(ctx, release, rooms);
	const screeningOn = rooms.some((r) => r.kind === 'screening');
	const greenOn = rooms.some((r) => r.kind === 'green');
	for (const room of rooms) {
		const channel = await ctx.rest.channels.fetch(room.channelId);
		const existing: Overwrite[] = (channel?.permission_overwrites ?? []).map((o: any) => ({
			id: String(o.id),
			type: Number(o.type),
			allow: String(o.allow ?? '0'),
			deny: String(o.deny ?? '0'),
		}));
		await writeOverwrite(ctx, room.channelId, existing, release.guildId, 0, {
			deny: CONNECT | (release.hideUntilSigned ? VIEW_CHANNEL : 0n),
			clearDeny: release.hideUntilSigned ? 0n : VIEW_CHANNEL,
		});
		const role = unlockRole(ready, room.kind, screeningOn, greenOn);
		if (role)
			await writeOverwrite(ctx, room.channelId, existing, role, 0, {
				allow: CONNECT | VIEW_CHANNEL,
			});
		for (const host of settings.hostRoleIds)
			await writeOverwrite(ctx, room.channelId, existing, host, 0, {
				allow: CONNECT | VIEW_CHANNEL,
			});
		// Waiting rooms that sit before the main room stay visible so guests can see where to go.
		if (room.kind !== 'main' && release.hideUntilSigned && ready.signedRoleId)
			await writeOverwrite(ctx, room.channelId, existing, ready.signedRoleId, 0, {
				allow: VIEW_CHANNEL | CONNECT,
			});
	}
	return ready;
}

/** Undo the gate on channels that are no longer gated (or on every channel of a deleted release). */
export async function removeGate(ctx: Ctx, release: Release, channelIds: string[]) {
	const settings = await getSettings(ctx.db, release.guildId);
	const roles = [
		release.signedRoleId,
		release.approvedRoleId,
		release.admittedRoleId,
		...settings.hostRoleIds,
	].filter(Boolean) as string[];
	for (const channelId of channelIds) {
		try {
			const channel = await ctx.rest.channels.fetch(channelId);
			const existing: Overwrite[] = (channel?.permission_overwrites ?? []).map((o: any) => ({
				id: String(o.id),
				type: Number(o.type),
				allow: String(o.allow ?? '0'),
				deny: String(o.deny ?? '0'),
			}));
			await writeOverwrite(ctx, channelId, existing, release.guildId, 0, {
				clearDeny: CONNECT | VIEW_CHANNEL,
			});
			for (const role of roles)
				await writeOverwrite(ctx, channelId, existing, role, 0, {
					clearAllow: CONNECT | VIEW_CHANNEL,
				});
		} catch (error) {
			log.warn(`[Release] could not open ${channelId}: ${(error as Error).message}`);
		}
	}
}

// ---- Facts and the check ----

/** The session a guest's waiting-room status is kept under: the live one, or 0 when there is none. */
async function stageSession(ctx: Ctx, release: Release): Promise<ReleaseSession | null> {
	return liveSession(ctx.db, release.id);
}

async function signatureFor(
	ctx: Ctx,
	release: Release,
	userId: string,
	session: ReleaseSession | null
) {
	const sig = await activeSignature(ctx.db, release.id, userId);
	const latest = await latestVersion(ctx.db, release.id);
	const counts =
		!!sig &&
		!!latest &&
		signatureCounts(sig, release, latest.version, session?.startedAt ?? null, sec(ctx));
	return { sig, latest, counts };
}

export type JoinResult = {
	allowed: boolean;
	verdict: string;
	gatedChannelIds: string[];
	disconnected?: boolean;
	message?: string;
};

async function occupants(ctx: Ctx, guildId: string, channelId: string): Promise<number> {
	const r = await ctx.db
		.prepare(
			'SELECT COUNT(*) AS n FROM live_voice_states WHERE guild_id = ? AND channel_id = ?'
		)
		.bind(guildId, channelId)
		.first();
	return Number(r?.n ?? 0);
}

/**
 * Check one member in one gated room. Used when they join and by the sweep. With `act` it also
 * turns them away (disconnect and a DM) and, for a waiting room, puts them in the queue.
 */
export async function checkMember(
	ctx: Ctx,
	guildId: string,
	userId: string,
	channelId: string,
	roleIdsIn: string[] | null,
	act: boolean
): Promise<JoinResult> {
	const gated = await listGated(ctx, guildId);
	const none: JoinResult = { allowed: true, verdict: 'not_gated', gatedChannelIds: gated };
	const settings = await getSettings(ctx.db, guildId);
	if (!settings.enabled || !gated.includes(channelId)) return none;
	const gate = await findGate(ctx.db, guildId, channelId);
	if (!gate) return none;
	const { release, kind } = gate;
	if (!release.enabled) return { ...none, verdict: 'release_off' };

	let roleIds = roleIdsIn;
	try {
		roleIds = roleIds ?? (await memberRoles(ctx, guildId, userId));
	} catch (error) {
		log.warn(`[Release] could not read roles of ${userId}: ${(error as Error).message}`);
	}
	if (roleIds === null || roleIds === undefined) {
		// Not in the server, or Discord would not say: shut.
		return turnAway(ctx, release, userId, 'needs_signature', act, gated);
	}

	const rooms = await listRooms(ctx.db, release.id);
	const screeningOn = rooms.some((r) => r.kind === 'screening');
	const greenOn = rooms.some((r) => r.kind === 'green');
	const session = await stageSession(ctx, release);
	const exempt = await isHost(ctx, settings, guildId, userId, roleIds);
	const { counts } = await signatureFor(ctx, release, userId, session);
	const admission = await getAdmission(ctx.db, release.id, session?.id ?? 0, userId);

	const verdict = decideAccess({
		featureOn: settings.enabled,
		release,
		exempt,
		memberRoleIds: roleIds,
		signed: counts,
		kind,
		screeningOn,
		greenOn,
		sessionLive: !!session,
		status: (admission?.status ?? 'none') as StageStatus,
	});
	if (verdict !== 'allowed') return turnAway(ctx, release, userId, verdict, act, gated);

	// Extra limit the core does not model: a cap on guests in the room. It can only refuse more.
	if (
		release.guestCap &&
		!exempt &&
		(await occupants(ctx, guildId, channelId)) > release.guestCap
	) {
		return turnAway(
			ctx,
			release,
			userId,
			'full' as any,
			act,
			gated,
			'This room is full right now.'
		);
	}

	if (act && !exempt && (kind === 'screening' || kind === 'green')) {
		const { isNew } = await markWaiting(ctx.db, release, session?.id ?? 0, userId, sec(ctx));
		if (isNew && settings.notifyOn.includes('waiting'))
			await announceWaiting(
				ctx,
				release,
				settings,
				userId,
				channelId,
				kind,
				screeningOn,
				greenOn
			);
	}
	return { allowed: true, verdict: 'allowed', gatedChannelIds: gated };
}

async function listGated(ctx: Ctx, guildId: string): Promise<string[]> {
	const { results } = await ctx.db
		.prepare(
			`SELECT rr.channel_id FROM release_rooms rr JOIN releases r ON r.id = rr.release_id
			 WHERE rr.guild_id = ? AND r.enabled = 1`
		)
		.bind(guildId)
		.all();
	return (results ?? []).map((r: any) => String(r.channel_id));
}

async function turnAway(
	ctx: Ctx,
	release: Release,
	userId: string,
	verdict: string,
	act: boolean,
	gated: string[],
	messageOverride?: string
): Promise<JoinResult> {
	const message =
		messageOverride ??
		(VERDICT_MESSAGE as Record<string, string>)[verdict] ??
		'You cannot join this room.';
	const out: JoinResult = { allowed: false, verdict, gatedChannelIds: gated, message };
	if (!act) return out;
	try {
		await ctx.rest.members.setVoiceChannel(release.guildId, userId, null, 'Release Rooms');
		out.disconnected = true;
	} catch {
		// Not in a call any more, or I may not move them: the DM still tells them why.
	}
	await dm(ctx, release, userId, verdict, message);
	return out;
}

async function dm(ctx: Ctx, release: Release, userId: string, verdict: string, message: string) {
	const rows: any[] = [];
	if (verdict === 'needs_signature') {
		const hint =
			release.signWhere === 'web'
				? 'Sign on the web page'
				: release.signWhere === 'both'
					? 'Run /release sign in the server, or sign on the web page'
					: 'Run /release sign in the server';
		message = `${message}\n${hint}.`;
		if (release.signWhere !== 'discord')
			rows.push({
				type: 1,
				components: [
					{ type: 2, style: 5, label: 'Open the release', url: signLink(ctx, release) },
				],
			});
	}
	try {
		await ctx.rest.users.dm(userId, {
			content: `**${release.name}**\n${message}`.slice(0, 1900),
			allowed_mentions: NO_MENTIONS,
			...(rows.length ? { components: rows } : {}),
		});
	} catch {
		// Their DMs may be closed; the disconnect already told them something is wrong.
	}
}

async function announceWaiting(
	ctx: Ctx,
	release: Release,
	settings: ReleaseSettings,
	userId: string,
	channelId: string,
	kind: string,
	screeningOn: boolean,
	greenOn: boolean
) {
	if (!settings.hostChannelId) return;
	const buttons: any[] = [];
	if (kind === 'screening' && screeningOn && greenOn)
		buttons.push({
			type: 2,
			style: 1,
			label: 'Approve to green room',
			custom_id: `release:approve:${release.id}:${userId}`,
		});
	buttons.push({
		type: 2,
		style: 3,
		label: 'Admit to the show',
		custom_id: `release:admit:${release.id}:${userId}`,
	});
	buttons.push({
		type: 2,
		style: 4,
		label: 'Decline',
		custom_id: `release:decline:${release.id}:${userId}`,
	});
	try {
		await ctx.rest.channels.send(settings.hostChannelId, {
			content: `${settings.hostPingRoleId ? `<@&${settings.hostPingRoleId}> ` : ''}<@${userId}> is waiting in <#${channelId}> (${kind === 'screening' ? 'screening' : 'green room'}) for **${release.name}**.`,
			allowed_mentions: {
				parse: [],
				users: [],
				roles: settings.hostPingRoleId ? [settings.hostPingRoleId] : [],
			},
			components: [{ type: 1, components: buttons }],
		});
	} catch (error) {
		log.warn(`[Release] could not tell the hosts: ${(error as Error).message}`);
	}
}

// ---- Signing ----

export type SignResult =
	{ ok: true; signature: Signature; warning?: string } | { ok: false; error: string };

export async function mayMemberSign(
	ctx: Ctx,
	release: Release,
	userId: string,
	roleIds: string[]
): Promise<{ ok: true } | { ok: false; error: string }> {
	const invited = await hasInvite(ctx.db, release.id, userId);
	const may = maySign(release, roleIds, invited);
	if (may.ok) return { ok: true };
	return {
		ok: false,
		error:
			(may as { reason: string }).reason === 'invite'
				? 'This release is by invitation. Ask a host to invite you.'
				: 'Your roles do not let you sign this release.',
	};
}

/**
 * What the signer was shown and how they agreed, from the page or the command that took the
 * signature. The service checks that consent was given and decides what to keep.
 */
export type ShownEvidence = {
	renderedText: string;
	username: string | null;
	displayName: string | null;
	econsent: 'checkbox' | 'notice';
	ip: string | null;
	userAgent: string | null;
};

/** Sign a release for a member. The answers are checked here, never trusted from the form. */
export async function signRelease(
	ctx: Ctx,
	release: Release,
	userId: string,
	roleIds: string[],
	answers: { name?: unknown; fields?: Record<string, unknown>; ticks?: unknown },
	source: 'discord' | 'web',
	versionId?: number,
	shown?: ShownEvidence
): Promise<SignResult> {
	const settings = await getSettings(ctx.db, release.guildId);
	if (!settings.enabled || !release.enabled)
		return { ok: false, error: 'This release is not open.' };
	const may = await mayMemberSign(ctx, release, userId, roleIds);
	if (!may.ok) return { ok: false, error: (may as { error: string }).error };
	const latest = await latestVersion(ctx.db, release.id);
	if (!latest) return { ok: false, error: 'This release has no text yet.' };
	// A form opened before the text changed must not sign the new text.
	if (versionId !== undefined && versionId !== latest.id)
		return {
			ok: false,
			error: 'The release changed while you were reading it. Open it again.',
		};
	const checked = checkAnswers(release, latest.clauses.length, answers);
	if (!checked.ok)
		return { ok: false, error: (checked as { errors: string[] }).errors.join(' ') };
	// A web signature needs the box ticked; the Discord button carries the notice instead.
	if (source === 'web' && shown?.econsent !== 'checkbox')
		return {
			ok: false,
			error: 'Tick the box that agrees to sign electronically, then sign.',
		};
	const now = sec(ctx);
	const evidence = shown
		? {
				username: cleanEvidence(shown.username, 80),
				displayName: cleanEvidence(shown.displayName, 80),
				renderedText: shown.renderedText,
				renderedHash: await hashText(signedContent(shown.renderedText, latest.clauses)),
				econsent: shown.econsent,
				ip: release.captureNetwork ? cleanIp(shown.ip) : null,
				userAgent: release.captureNetwork ? cleanEvidence(shown.userAgent, 300) : null,
				counterparty: release.counterparty,
				governingLaw: release.governingLaw,
			}
		: undefined;
	const id = await addSignature(ctx.db, {
		release,
		userId,
		version: latest,
		now,
		expiresAt: expiryFor(release, now),
		method: release.signMethod,
		source,
		signedName: checked.value.signedName,
		fieldValues: checked.value.fieldValues,
		evidence,
	});
	await markInviteUsed(ctx.db, release.id, userId, now);
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: userId,
		action: 'signed',
		detail: `v${latest.version} via ${source}`,
		now,
	});
	let warning: string | undefined;
	try {
		await grantRoles(ctx, release, userId, ['signed']);
	} catch (error) {
		warning =
			'I signed you, but I could not give you the role that opens the room. Ask a host to check my permissions.';
		await audit(ctx.db, {
			guildId: release.guildId,
			releaseId: release.id,
			userId,
			action: 'role_grant_failed',
			detail: (error as Error).message,
			now,
		});
	}
	if (settings.notifyOn.includes('signed') && settings.hostChannelId)
		await ctx.rest.channels
			.send(settings.hostChannelId, {
				content: `<@${userId}> signed **${release.name}** (v${latest.version}).`,
				allowed_mentions: NO_MENTIONS,
			})
			.catch(() => {});
	// The signer's own copy: a link to their record, sent by DM. A closed DM does not undo the signing.
	try {
		await ctx.rest.users.dm(userId, {
			content: `You signed **${release.name}** (v${latest.version}). Your copy: ${recordLink(ctx, release)}\nYou can read it, download it or withdraw consent to electronic records there.`,
			allowed_mentions: NO_MENTIONS,
		});
	} catch {
		// A closed DM does not undo the signing.
	}
	const signature = (await activeSignature(ctx.db, release.id, userId))!;
	return { ok: true, signature: { ...signature, id }, warning };
}

type Stage = 'signed' | 'approved' | 'admitted';
const ROLE_FOR: Record<
	Stage,
	keyof Pick<Release, 'signedRoleId' | 'approvedRoleId' | 'admittedRoleId'>
> = {
	signed: 'signedRoleId',
	approved: 'approvedRoleId',
	admitted: 'admittedRoleId',
};

/** Give a member the role for a stage, making the release's roles first if they are missing. */
export async function grantRoles(ctx: Ctx, release: Release, userId: string, stages: Stage[]) {
	const rooms = await listRooms(ctx.db, release.id);
	const ready = await ensureRoles(ctx, release, rooms);
	for (const s of stages) {
		const role = ready[ROLE_FOR[s]];
		if (role) await ctx.rest.members.addRole(release.guildId, userId, role, 'Release Rooms');
	}
}

export async function takeRoles(ctx: Ctx, release: Release, userId: string, stages: Stage[]) {
	for (const s of stages) {
		const role = release[ROLE_FOR[s]];
		if (!role) continue;
		try {
			await ctx.rest.members.removeRole(release.guildId, userId, role, 'Release Rooms');
		} catch (error: any) {
			if (error?.status !== 404) throw error;
		}
	}
}

/** Where is this member in voice right now, if anywhere? */
async function voiceChannelOf(ctx: Ctx, guildId: string, userId: string): Promise<string | null> {
	const r = await ctx.db
		.prepare('SELECT channel_id FROM live_voice_states WHERE guild_id = ? AND user_id = ?')
		.bind(guildId, userId)
		.first();
	return r ? String(r.channel_id) : null;
}

async function disconnectFromRelease(ctx: Ctx, release: Release, userId: string) {
	const at = await voiceChannelOf(ctx, release.guildId, userId);
	if (!at) return;
	const rooms = await listRooms(ctx.db, release.id);
	if (rooms.some((r) => r.channelId === at))
		await ctx.rest.members
			.setVoiceChannel(release.guildId, userId, null, 'Release Rooms')
			.catch(() => {});
}

/** Take a signature back: yours (if the release allows it) or, for a host, anyone's. */
export async function revokeFor(
	ctx: Ctx,
	release: Release,
	userId: string,
	by: string,
	reason: string | null
): Promise<boolean> {
	const done = await revokeSignature(ctx.db, release.id, userId, by, reason, sec(ctx));
	if (!done) return false;
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: by,
		action: 'revoked',
		detail: reason,
		now: sec(ctx),
	});
	await takeRoles(ctx, release, userId, ['signed', 'approved', 'admitted']).catch(() => {});
	await disconnectFromRelease(ctx, release, userId).catch(() => {});
	const settings = await getSettings(ctx.db, release.guildId);
	if (settings.notifyOn.includes('revoked') && settings.hostChannelId)
		await ctx.rest.channels
			.send(settings.hostChannelId, {
				content: `<@${userId}>'s signature for **${release.name}** was revoked.`,
				allowed_mentions: NO_MENTIONS,
			})
			.catch(() => {});
	return true;
}

// ---- Waiting rooms: approve, admit, decline ----

async function currentSessionId(ctx: Ctx, release: Release): Promise<number> {
	return (await liveSession(ctx.db, release.id))?.id ?? 0;
}

async function moveTo(ctx: Ctx, release: Release, userId: string, channelId: string) {
	const at = await voiceChannelOf(ctx, release.guildId, userId);
	if (!at) return;
	await ctx.rest.members
		.setVoiceChannel(release.guildId, userId, channelId, 'Release Rooms')
		.catch(() => {});
}

/** Pass a guest from screening to the green room. */
export async function approveGuest(ctx: Ctx, release: Release, userId: string, by: string) {
	const sessionId = await currentSessionId(ctx, release);
	await decideAdmission(ctx.db, release, sessionId, userId, 'approved', by, null, sec(ctx));
	await grantRoles(ctx, release, userId, ['approved']);
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: by,
		action: 'approved',
		now: sec(ctx),
	});
	const green = (await listRooms(ctx.db, release.id)).find((r) => r.kind === 'green');
	if (green) await moveTo(ctx, release, userId, green.channelId);
}

/** Let a guest into the show. */
export async function admitGuest(ctx: Ctx, release: Release, userId: string, by: string) {
	const sessionId = await currentSessionId(ctx, release);
	await decideAdmission(ctx.db, release, sessionId, userId, 'admitted', by, null, sec(ctx));
	await grantRoles(ctx, release, userId, ['approved', 'admitted']);
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: by,
		action: 'admitted',
		now: sec(ctx),
	});
	const main = (await listRooms(ctx.db, release.id)).find((r) => r.kind === 'main');
	if (main) await moveTo(ctx, release, userId, main.channelId);
	await ctx.rest.users
		.dm(userId, {
			content: `You are on. Welcome to **${release.name}**.`,
			allowed_mentions: NO_MENTIONS,
		})
		.catch(() => {});
}

export async function declineGuest(
	ctx: Ctx,
	release: Release,
	userId: string,
	by: string,
	reason: string | null
) {
	const sessionId = await currentSessionId(ctx, release);
	await decideAdmission(ctx.db, release, sessionId, userId, 'declined', by, reason, sec(ctx));
	await takeRoles(ctx, release, userId, ['approved', 'admitted']).catch(() => {});
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: by,
		action: 'declined',
		detail: reason,
		now: sec(ctx),
	});
	await disconnectFromRelease(ctx, release, userId).catch(() => {});
	await ctx.rest.users
		.dm(userId, {
			content:
				`A host could not take you on **${release.name}** this time.${reason ? `\nReason: ${reason}` : ''}`.slice(
					0,
					1900
				),
			allowed_mentions: NO_MENTIONS,
		})
		.catch(() => {});
}

export async function admitAll(ctx: Ctx, release: Release, by: string): Promise<number> {
	const sessionId = await currentSessionId(ctx, release);
	const waiting = [
		...(await listAdmissions(ctx.db, release.id, sessionId, 'waiting')),
		...(await listAdmissions(ctx.db, release.id, sessionId, 'approved')),
	];
	for (const w of waiting) await admitGuest(ctx, release, w.userId, by);
	return waiting.length;
}

export async function inviteGuest(ctx: Ctx, release: Release, userId: string, by: string) {
	const res = await addInvite(ctx.db, release, userId, by, sec(ctx));
	if (!res.ok) return res;
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId,
		actorId: by,
		action: 'invited',
		now: sec(ctx),
	});
	await ctx.rest.users
		.dm(userId, {
			content:
				`You are invited to sign the release for **${release.name}**.${release.signWhere === 'web' ? '' : ' Run /release sign in the server.'}${release.signWhere === 'discord' ? '' : `\n${signLink(ctx, release)}`}`.slice(
					0,
					1900
				),
			allowed_mentions: NO_MENTIONS,
		})
		.catch(() => {});
	return { ok: true as const };
}

// ---- Sessions and recording ----

export type SessionResult =
	| { ok: true; session: ReleaseSession; recording: boolean; note?: string }
	| { ok: false; error: string };

export async function beginSession(
	ctx: Ctx,
	release: Release,
	by: string,
	title: string
): Promise<SessionResult> {
	const wantsRecording = release.recordMode !== 'off';
	const agent = release.recordAgentId
		? await getAgent(ctx.db, release.guildId, release.recordAgentId)
		: null;
	const session = await startSession(
		ctx.db,
		release,
		title,
		by,
		wantsRecording && !!agent,
		sec(ctx)
	);
	if (!session) return { ok: false, error: 'A session is already live. End it first.' };
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		actorId: by,
		action: 'session_started',
		detail: title,
		now: sec(ctx),
	});
	let note: string | undefined;
	let recording = false;
	const rooms = await listRooms(ctx.db, release.id);
	const main = rooms.find((r) => r.kind === 'main');
	if (wantsRecording) {
		if (!agent || agent.revokedAt)
			note =
				'Recording is on for this release but no agent is set, so nothing is being recorded.';
		else if (!release.coversRecording)
			note = 'This release does not cover recording, so nothing is being recorded.';
		else if (!main) note = 'There is no main room to record.';
		else {
			await enqueueJob(
				ctx.db,
				{
					agentId: agent.id,
					guildId: release.guildId,
					releaseId: release.id,
					sessionId: session.id,
					type: 'start',
					payload: {
						channel_id: main.channelId,
						title: title || release.name,
						settings: {
							transcribe: release.transcribeProvider,
							language: release.language,
							template: release.template,
							outputs: release.recordOutputs,
							retention_days: release.recordRetentionDays,
						},
					},
				},
				sec(ctx)
			);
			recording = true;
			const notice = release.recordingNotice || 'This room is being recorded.';
			await ctx.rest.channels
				.send(main.channelId, {
					content: `🔴 ${notice}`.slice(0, 1900),
					allowed_mentions: NO_MENTIONS,
				})
				.catch(() => {});
			await ctx.rest.channels
				.setVoiceStatus?.(main.channelId, '🔴 Recording', 'Release Rooms')
				.catch?.(() => {});
			await audit(ctx.db, {
				guildId: release.guildId,
				releaseId: release.id,
				actorId: by,
				action: 'recording_requested',
				now: sec(ctx),
			});
		}
	}
	return { ok: true, session, recording, note };
}

export async function finishSession(
	ctx: Ctx,
	release: Release,
	by: string
): Promise<{ ok: true; session: ReleaseSession } | { ok: false; error: string }> {
	const session = await liveSession(ctx.db, release.id);
	if (!session) return { ok: false, error: 'No session is live.' };
	await endSession(ctx.db, session.id, by, sec(ctx));
	await audit(ctx.db, {
		guildId: release.guildId,
		releaseId: release.id,
		actorId: by,
		action: 'session_ended',
		now: sec(ctx),
	});
	if (session.record && release.recordAgentId)
		await enqueueJob(
			ctx.db,
			{
				agentId: release.recordAgentId,
				guildId: release.guildId,
				releaseId: release.id,
				sessionId: session.id,
				type: 'stop',
				payload: {},
			},
			sec(ctx)
		).catch(() => {});
	const rooms = await listRooms(ctx.db, release.id);
	const main = rooms.find((r) => r.kind === 'main');
	if (session.record && main)
		await ctx.rest.channels
			.setVoiceStatus?.(main.channelId, '', 'Release Rooms')
			.catch?.(() => {});
	// The guests' places in the waiting rooms were for this session.
	const placed = [
		...(await listAdmissions(ctx.db, release.id, session.id, 'approved')),
		...(await listAdmissions(ctx.db, release.id, session.id, 'admitted')),
	];
	for (const p of placed)
		await takeRoles(ctx, release, p.userId, ['approved', 'admitted']).catch(() => {});
	await clearAdmissions(ctx.db, release.id, session.id);
	return { ok: true, session };
}

/** The people who may be recorded right now: those with a signature that counts. */
export async function roster(ctx: Ctx, release: Release): Promise<string[]> {
	if (!release.coversRecording) return [];
	const session = await liveSession(ctx.db, release.id);
	const latest = await latestVersion(ctx.db, release.id);
	if (!latest) return [];
	const { results } = await ctx.db
		.prepare(`SELECT * FROM release_signatures WHERE release_id = ? AND status = 'active'`)
		.bind(release.id)
		.all();
	const out: string[] = [];
	for (const r of results ?? []) {
		if (
			signatureCounts(
				{
					status: r.status,
					expiresAt: Number(r.expires_at ?? 0),
					version: Number(r.version),
					signedAt: Number(r.signed_at),
				},
				release,
				latest.version,
				session?.startedAt ?? null,
				sec(ctx)
			)
		)
			out.push(String(r.user_id));
	}
	return out;
}

// ---- The panel message ----

export async function postPanel(ctx: Ctx, release: Release, channelId: string) {
	const latest = await latestVersion(ctx.db, release.id);
	const text = latest ? excerpt(latest.text, 700).shown : 'This room needs a signed release.';
	const body = {
		embeds: [
			{
				title: `Sign the release: ${release.name}`,
				description: text,
				color: 0xf59e0b,
				footer: { text: 'Press the button to read the whole release and sign.' },
			},
		],
		components: [
			{
				type: 1,
				components: [
					...(release.signWhere !== 'web'
						? [
								{
									type: 2,
									style: 1,
									label: 'Sign the release',
									custom_id: `release:open:${release.id}`,
								},
							]
						: []),
					...(release.signWhere !== 'discord'
						? [
								{
									type: 2,
									style: 5,
									label: 'Sign on the web',
									url: signLink(ctx, release),
								},
							]
						: []),
				],
			},
		],
		allowed_mentions: NO_MENTIONS,
	};
	if (release.panelChannelId === channelId && release.panelMessageId) {
		try {
			await ctx.rest.channels.editMessage(channelId, release.panelMessageId, body);
			return release.panelMessageId;
		} catch {
			// The message was deleted; post a new one.
		}
	}
	const sent = await ctx.rest.channels.send(channelId, body);
	await setPanel(ctx.db, release.id, channelId, String(sent.id));
	return String(sent.id);
}

// ---- Sweep ----

/**
 * Check everyone sitting in a gated room, once a minute. Catches what a join check cannot: a
 * signature revoked or expired, a session that ended, a role that was removed, a guest who waited
 * too long. Also drops admissions left over from a show that is long over.
 */
export async function sweepGuild(
	ctx: Ctx,
	guildId: string
): Promise<{ checked: number; removed: number }> {
	const settings = await getSettings(ctx.db, guildId);
	if (!settings.enabled) return { checked: 0, removed: 0 };
	// Old revoked signatures go when the owner set a retention period.
	if (settings.retentionDays)
		await pruneSignatures(ctx.db, guildId, settings.retentionDays, sec(ctx));
	const gated = await listGated(ctx, guildId);
	if (!gated.length) return { checked: 0, removed: 0 };
	const { results } = await ctx.db
		.prepare(
			`SELECT user_id, channel_id FROM live_voice_states WHERE guild_id = ? AND channel_id IN (${gated.map(() => '?').join(',')})`
		)
		.bind(guildId, ...gated)
		.all();
	let removed = 0;
	for (const row of results ?? []) {
		const res = await checkMember(
			ctx,
			guildId,
			String(row.user_id),
			String(row.channel_id),
			null,
			true
		);
		if (!res.allowed) removed++;
	}
	for (const release of await listReleases(ctx.db, guildId)) {
		if (release.waitingTimeoutMinutes) {
			const sessionId = await currentSessionId(ctx, release);
			const limit = sec(ctx) - release.waitingTimeoutMinutes * 60;
			for (const w of await listAdmissions(ctx.db, release.id, sessionId, 'waiting')) {
				if (w.waitingSince > limit) continue;
				await declineGuest(ctx, release, w.userId, 'timeout', 'You waited too long.');
				removed++;
			}
		}
	}
	return { checked: (results ?? []).length, removed };
}

/** The minute sweep: every server with Release Rooms on. One server failing does not stop the rest. */
export async function sweepAllReleases(
	ctx: Ctx
): Promise<{ guilds: number; checked: number; removed: number }> {
	const { results } = await ctx.db
		.prepare(`SELECT guild_id FROM release_settings WHERE enabled = 1 LIMIT 200`)
		.all();
	let checked = 0;
	let removed = 0;
	for (const row of results ?? []) {
		try {
			const r = await sweepGuild(ctx, String(row.guild_id));
			checked += r.checked;
			removed += r.removed;
		} catch (error) {
			log.warn(`[Release] sweep failed for ${row.guild_id}: ${(error as Error).message}`);
		}
	}
	return { guilds: (results ?? []).length, checked, removed };
}

export { addVersion };
export { fillVariables, mustSign };
export type { ReleaseVersion };
