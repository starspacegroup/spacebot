/**
 * Release Rooms: saving and loading. The rules are in src/lib/releases/engine.ts and the entry
 * decision in src/lib/server/release-gate.ts; this file is the part that touches D1.
 *
 * Versions and the audit log are append-only. A signature points at the exact version row it was
 * made against and carries that text's hash, so edits to a release never change what was signed.
 */

import {
	LIMITS,
	hashText,
	signedContent,
	type FieldSetting,
	type Release,
	type ReleaseInput,
	type VersionInput,
} from '../releases/engine.js';

export const nowSeconds = () => Math.floor(Date.now() / 1000);

const parseList = (raw: unknown): string[] => {
	try {
		const v = JSON.parse(String(raw ?? '[]'));
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
};
const parseFields = (raw: unknown): FieldSetting[] => {
	try {
		const v = JSON.parse(String(raw ?? '[]'));
		return Array.isArray(v)
			? v.map((f: any) => ({ key: f.key, required: f.required !== false }))
			: [];
	} catch {
		return [];
	}
};
const nullable = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));
const nullableNumber = (v: unknown) =>
	v === null || v === undefined || v === '' ? null : Number(v);

export type ReleaseSettings = {
	guildId: string;
	enabled: boolean;
	hostRoleIds: string[];
	readerRoleIds: string[];
	hostChannelId: string | null;
	hostPingRoleId: string | null;
	notifyOn: string[];
	retentionDays: number | null;
};

export const DEFAULT_SETTINGS = (guildId: string): ReleaseSettings => ({
	guildId,
	enabled: false,
	hostRoleIds: [],
	readerRoleIds: [],
	hostChannelId: null,
	hostPingRoleId: null,
	notifyOn: ['waiting'],
	retentionDays: null,
});

export async function getSettings(db: any, guildId: string): Promise<ReleaseSettings> {
	const r = await db
		.prepare('SELECT * FROM release_settings WHERE guild_id = ?')
		.bind(guildId)
		.first();
	if (!r) return DEFAULT_SETTINGS(guildId);
	return {
		guildId,
		enabled: !!r.enabled,
		hostRoleIds: parseList(r.host_role_ids),
		readerRoleIds: parseList(r.reader_role_ids),
		hostChannelId: nullable(r.host_channel_id),
		hostPingRoleId: nullable(r.host_ping_role_id),
		notifyOn: parseList(r.notify_on),
		retentionDays: nullableNumber(r.retention_days),
	};
}

export async function saveSettings(db: any, s: ReleaseSettings): Promise<void> {
	await db
		.prepare(
			`INSERT INTO release_settings
			 (guild_id, enabled, host_role_ids, reader_role_ids, host_channel_id, host_ping_role_id,
			  notify_on, retention_days, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
			 ON CONFLICT(guild_id) DO UPDATE SET
			  enabled = excluded.enabled, host_role_ids = excluded.host_role_ids,
			  reader_role_ids = excluded.reader_role_ids, host_channel_id = excluded.host_channel_id,
			  host_ping_role_id = excluded.host_ping_role_id, notify_on = excluded.notify_on,
			  retention_days = excluded.retention_days, updated_at = CURRENT_TIMESTAMP`
		)
		.bind(
			s.guildId,
			s.enabled ? 1 : 0,
			JSON.stringify(s.hostRoleIds),
			JSON.stringify(s.readerRoleIds),
			s.hostChannelId,
			s.hostPingRoleId,
			JSON.stringify(s.notifyOn),
			s.retentionDays
		)
		.run();
}

export const rowToRelease = (r: any): Release => ({
	id: Number(r.id),
	guildId: String(r.guild_id),
	name: r.name,
	enabled: !!r.enabled,
	signMethod: r.sign_method,
	signWhere: r.sign_where,
	fields: parseFields(r.fields),
	minAge: nullableNumber(r.min_age),
	expiryMode: r.expiry_mode,
	expiryDays: nullableNumber(r.expiry_days),
	expiryDate: nullable(r.expiry_date),
	resignMode: r.resign_mode,
	resignPeriodDays: nullableNumber(r.resign_period_days),
	allowRevoke: !!r.allow_revoke,
	mustMode: r.must_mode,
	mustRoleIds: parseList(r.must_role_ids),
	mayMode: r.may_mode,
	mayRoleIds: parseList(r.may_role_ids),
	hideUntilSigned: !!r.hide_until_signed,
	admissionMode: r.admission_mode,
	waitingTimeoutMinutes: nullableNumber(r.waiting_timeout_minutes),
	guestCap: nullableNumber(r.guest_cap),
	sessionRequired: !!r.session_required,
	signedRoleId: nullable(r.signed_role_id),
	approvedRoleId: nullable(r.approved_role_id),
	admittedRoleId: nullable(r.admitted_role_id),
	coversRecording: !!r.covers_recording,
	recordingNotice: r.recording_notice ?? '',
	recordMode: r.record_mode,
	recordAgentId: nullableNumber(r.record_agent_id),
	recordOutputs: parseList(r.record_outputs),
	transcribeProvider: r.transcribe_provider,
	language: r.language,
	template: r.template,
	recordRetentionDays: nullableNumber(r.record_retention_days),
	panelChannelId: nullable(r.panel_channel_id),
	panelMessageId: nullable(r.panel_message_id),
	counterparty: r.counterparty ?? '',
	governingLaw: r.governing_law ?? '',
	captureNetwork: r.capture_network === undefined ? true : !!r.capture_network,
});

export async function listReleases(db: any, guildId: string): Promise<Release[]> {
	const { results } = await db
		.prepare('SELECT * FROM releases WHERE guild_id = ? ORDER BY id')
		.bind(guildId)
		.all();
	return (results ?? []).map(rowToRelease);
}

export async function getRelease(db: any, guildId: string, id: number): Promise<Release | null> {
	const r = await db
		.prepare('SELECT * FROM releases WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToRelease(r) : null;
}

/** Find a release by id or (case-insensitive) name; with no name, the server's only release. */
export function pickRelease(
	releases: Release[],
	named?: unknown
): Release | 'none' | 'many' | null {
	const live = releases.filter((r) => r.enabled);
	if (named !== undefined && named !== null && String(named).trim() !== '') {
		const q = String(named).trim().toLowerCase();
		return (
			live.find((r) => String(r.id) === q || r.name.toLowerCase() === q) ??
			live.find((r) => r.name.toLowerCase().startsWith(q)) ??
			null
		);
	}
	if (live.length === 0) return 'none';
	return live.length === 1 ? live[0] : 'many';
}

const COLUMNS = (i: ReleaseInput) => ({
	name: i.name,
	enabled: i.enabled ? 1 : 0,
	sign_method: i.signMethod,
	sign_where: i.signWhere,
	fields: JSON.stringify(i.fields),
	min_age: i.minAge,
	expiry_mode: i.expiryMode,
	expiry_days: i.expiryDays,
	expiry_date: i.expiryDate,
	resign_mode: i.resignMode,
	resign_period_days: i.resignPeriodDays,
	allow_revoke: i.allowRevoke ? 1 : 0,
	must_mode: i.mustMode,
	must_role_ids: JSON.stringify(i.mustRoleIds),
	may_mode: i.mayMode,
	may_role_ids: JSON.stringify(i.mayRoleIds),
	hide_until_signed: i.hideUntilSigned ? 1 : 0,
	admission_mode: i.admissionMode,
	waiting_timeout_minutes: i.waitingTimeoutMinutes,
	guest_cap: i.guestCap,
	session_required: i.sessionRequired ? 1 : 0,
	covers_recording: i.coversRecording ? 1 : 0,
	recording_notice: i.recordingNotice,
	record_mode: i.recordMode,
	record_agent_id: i.recordAgentId,
	record_outputs: JSON.stringify(i.recordOutputs),
	transcribe_provider: i.transcribeProvider,
	language: i.language,
	template: i.template,
	record_retention_days: i.recordRetentionDays,
	counterparty: i.counterparty,
	governing_law: i.governingLaw,
	capture_network: i.captureNetwork ? 1 : 0,
});

export async function createRelease(
	db: any,
	guildId: string,
	input: ReleaseInput,
	userId: string | null
): Promise<{ ok: true; id: number } | { ok: false; error: string }> {
	const n = await db
		.prepare('SELECT COUNT(*) AS n FROM releases WHERE guild_id = ?')
		.bind(guildId)
		.first();
	if (Number(n?.n ?? 0) >= LIMITS.releasesPerServer)
		return {
			ok: false,
			error: `A server can have up to ${LIMITS.releasesPerServer} releases.`,
		};
	const same = await db
		.prepare('SELECT 1 AS x FROM releases WHERE guild_id = ? AND lower(name) = lower(?)')
		.bind(guildId, input.name)
		.first();
	if (same) return { ok: false, error: 'A release with that name already exists.' };
	const cols = COLUMNS(input);
	const keys = Object.keys(cols);
	const res = await db
		.prepare(
			`INSERT INTO releases (guild_id, ${keys.join(', ')}, created_by)
			 VALUES (?, ${keys.map(() => '?').join(', ')}, ?)`
		)
		.bind(guildId, ...Object.values(cols), userId)
		.run();
	return { ok: true, id: Number(res.meta?.last_row_id) };
}

export async function updateRelease(
	db: any,
	guildId: string,
	id: number,
	input: ReleaseInput
): Promise<{ ok: true } | { ok: false; error: string }> {
	const same = await db
		.prepare(
			'SELECT 1 AS x FROM releases WHERE guild_id = ? AND lower(name) = lower(?) AND id <> ?'
		)
		.bind(guildId, input.name, id)
		.first();
	if (same) return { ok: false, error: 'A release with that name already exists.' };
	const cols = COLUMNS(input);
	await db
		.prepare(
			`UPDATE releases SET ${Object.keys(cols)
				.map((k) => `${k} = ?`)
				.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ? AND id = ?`
		)
		.bind(...Object.values(cols), guildId, id)
		.run();
	return { ok: true };
}

export async function setReleaseRoles(
	db: any,
	id: number,
	roles: { signed?: string | null; approved?: string | null; admitted?: string | null }
): Promise<void> {
	const sets: string[] = [];
	const args: unknown[] = [];
	if (roles.signed !== undefined) (sets.push('signed_role_id = ?'), args.push(roles.signed));
	if (roles.approved !== undefined)
		(sets.push('approved_role_id = ?'), args.push(roles.approved));
	if (roles.admitted !== undefined)
		(sets.push('admitted_role_id = ?'), args.push(roles.admitted));
	if (!sets.length) return;
	await db
		.prepare(`UPDATE releases SET ${sets.join(', ')} WHERE id = ?`)
		.bind(...args, id)
		.run();
}

export async function setPanel(
	db: any,
	id: number,
	channelId: string | null,
	messageId: string | null
): Promise<void> {
	await db
		.prepare('UPDATE releases SET panel_channel_id = ?, panel_message_id = ? WHERE id = ?')
		.bind(channelId, messageId, id)
		.run();
}

/** Delete a release and everything under it. Signatures go too: export them first. */
export async function deleteRelease(db: any, guildId: string, id: number): Promise<void> {
	for (const table of [
		'release_versions',
		'release_rooms',
		'release_signatures',
		'release_invites',
		'release_sessions',
		'release_admissions',
	])
		await db.prepare(`DELETE FROM ${table} WHERE release_id = ?`).bind(id).run();
	await db.prepare('DELETE FROM releases WHERE guild_id = ? AND id = ?').bind(guildId, id).run();
}

// ---- Versions ----

export type ReleaseVersion = {
	id: number;
	releaseId: number;
	version: number;
	text: string;
	clauses: string[];
	textHash: string;
	createdAt: string;
};

const rowToVersion = (r: any): ReleaseVersion => ({
	id: Number(r.id),
	releaseId: Number(r.release_id),
	version: Number(r.version),
	text: r.text,
	clauses: parseList(r.clauses),
	textHash: r.text_hash,
	createdAt: r.created_at,
});

export async function latestVersion(db: any, releaseId: number): Promise<ReleaseVersion | null> {
	const r = await db
		.prepare(
			'SELECT * FROM release_versions WHERE release_id = ? ORDER BY version DESC LIMIT 1'
		)
		.bind(releaseId)
		.first();
	return r ? rowToVersion(r) : null;
}

export async function getVersion(db: any, id: number): Promise<ReleaseVersion | null> {
	const r = await db.prepare('SELECT * FROM release_versions WHERE id = ?').bind(id).first();
	return r ? rowToVersion(r) : null;
}

export async function listVersions(db: any, releaseId: number): Promise<ReleaseVersion[]> {
	const { results } = await db
		.prepare('SELECT * FROM release_versions WHERE release_id = ? ORDER BY version DESC')
		.bind(releaseId)
		.all();
	return (results ?? []).map(rowToVersion);
}

/** Add a version. Identical text and clauses to the newest version is not a new version. */
export async function addVersion(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	input: VersionInput,
	userId: string | null
): Promise<{ created: boolean; version: ReleaseVersion }> {
	const hash = await hashText(signedContent(input.text, input.clauses));
	const last = await latestVersion(db, release.id);
	if (last && last.textHash === hash) return { created: false, version: last };
	const next = (last?.version ?? 0) + 1;
	const res = await db
		.prepare(
			`INSERT INTO release_versions (release_id, guild_id, version, text, clauses, text_hash, created_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			release.id,
			release.guildId,
			next,
			input.text,
			JSON.stringify(input.clauses),
			hash,
			userId
		)
		.run();
	const version = (await getVersion(db, Number(res.meta?.last_row_id)))!;
	return { created: true, version };
}

// ---- Rooms ----

export type ReleaseRoom = { channelId: string; kind: 'main' | 'green' | 'screening' };

export async function listRooms(db: any, releaseId: number): Promise<ReleaseRoom[]> {
	const { results } = await db
		.prepare(
			'SELECT channel_id, kind FROM release_rooms WHERE release_id = ? ORDER BY kind, channel_id'
		)
		.bind(releaseId)
		.all();
	return (results ?? []).map((r: any) => ({ channelId: String(r.channel_id), kind: r.kind }));
}

/**
 * Replace a release's rooms. One screening room and one green room at most, a limit on main
 * rooms, and a channel can belong to only one release.
 */
export async function setRooms(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	rooms: ReleaseRoom[]
): Promise<{ ok: true } | { ok: false; error: string }> {
	const seen = new Set<string>();
	for (const r of rooms) {
		if (!/^\d{17,20}$/.test(r.channelId)) return { ok: false, error: 'That is not a channel.' };
		if (seen.has(r.channelId)) return { ok: false, error: 'A channel is listed twice.' };
		seen.add(r.channelId);
	}
	if (rooms.filter((r) => r.kind === 'screening').length > 1)
		return { ok: false, error: 'A release has one screening room.' };
	if (rooms.filter((r) => r.kind === 'green').length > 1)
		return { ok: false, error: 'A release has one green room.' };
	if (rooms.length > LIMITS.rooms)
		return { ok: false, error: `A release can gate up to ${LIMITS.rooms} rooms.` };
	for (const r of rooms) {
		const taken = await db
			.prepare('SELECT release_id FROM release_rooms WHERE guild_id = ? AND channel_id = ?')
			.bind(release.guildId, r.channelId)
			.first();
		if (taken && Number(taken.release_id) !== release.id)
			return { ok: false, error: 'A channel can be in only one release.' };
	}
	await db.prepare('DELETE FROM release_rooms WHERE release_id = ?').bind(release.id).run();
	for (const r of rooms)
		await db
			.prepare(
				'INSERT INTO release_rooms (release_id, guild_id, channel_id, kind) VALUES (?, ?, ?, ?)'
			)
			.bind(release.id, release.guildId, r.channelId, r.kind)
			.run();
	return { ok: true };
}

/** The release that gates a channel, and what the channel is to it. */
export async function findGate(
	db: any,
	guildId: string,
	channelId: string
): Promise<{ release: Release; kind: ReleaseRoom['kind'] } | null> {
	const row = await db
		.prepare(
			`SELECT r.*, rr.kind AS room_kind FROM release_rooms rr
			 JOIN releases r ON r.id = rr.release_id
			 WHERE rr.guild_id = ? AND rr.channel_id = ?`
		)
		.bind(guildId, channelId)
		.first();
	return row ? { release: rowToRelease(row), kind: row.room_kind } : null;
}

export async function listGatedChannelIds(db: any, guildId: string): Promise<string[]> {
	const { results } = await db
		.prepare(
			`SELECT rr.channel_id FROM release_rooms rr JOIN releases r ON r.id = rr.release_id
			 WHERE rr.guild_id = ? AND r.enabled = 1`
		)
		.bind(guildId)
		.all();
	return (results ?? []).map((r: any) => String(r.channel_id));
}

// ---- Signatures ----

export type Signature = {
	id: number;
	releaseId: number;
	guildId: string;
	userId: string;
	versionId: number;
	version: number;
	textHash: string;
	signedAt: number;
	expiresAt: number;
	status: 'active' | 'revoked' | 'superseded';
	method: string;
	source: string;
	signedName: string | null;
	fieldValues: Record<string, string>;
	revokedAt: number | null;
	revokedBy: string | null;
	revokeReason: string | null;
	username: string | null;
	displayName: string | null;
	renderedText: string | null;
	renderedHash: string | null;
	econsent: string;
	ip: string | null;
	userAgent: string | null;
	counterparty: string;
	governingLaw: string;
	consentWithdrawnAt: number | null;
};

const rowToSignature = (r: any): Signature => {
	let fieldValues: Record<string, string> = {};
	try {
		fieldValues = JSON.parse(r.field_values || '{}');
	} catch {
		// A damaged value is shown as no answers rather than failing the page.
	}
	return {
		id: Number(r.id),
		releaseId: Number(r.release_id),
		guildId: String(r.guild_id),
		userId: String(r.user_id),
		versionId: Number(r.version_id),
		version: Number(r.version),
		textHash: r.text_hash,
		signedAt: Number(r.signed_at),
		expiresAt: Number(r.expires_at ?? 0),
		status: r.status,
		method: r.method,
		source: r.source,
		signedName: nullable(r.signed_name),
		fieldValues,
		revokedAt: nullableNumber(r.revoked_at),
		revokedBy: nullable(r.revoked_by),
		revokeReason: nullable(r.revoke_reason),
		username: nullable(r.username),
		displayName: nullable(r.display_name),
		renderedText: nullable(r.rendered_text),
		renderedHash: nullable(r.rendered_hash),
		econsent: r.econsent ?? '',
		ip: nullable(r.ip),
		userAgent: nullable(r.user_agent),
		counterparty: r.counterparty ?? '',
		governingLaw: r.governing_law ?? '',
		consentWithdrawnAt: nullableNumber(r.consent_withdrawn_at),
	};
};

export async function activeSignature(
	db: any,
	releaseId: number,
	userId: string
): Promise<Signature | null> {
	const r = await db
		.prepare(
			`SELECT * FROM release_signatures WHERE release_id = ? AND user_id = ? AND status = 'active'
			 ORDER BY id DESC LIMIT 1`
		)
		.bind(releaseId, userId)
		.first();
	return r ? rowToSignature(r) : null;
}

/** What is kept beside a signature as evidence of who signed and what they saw. */
export type SignatureEvidence = {
	username: string | null;
	displayName: string | null;
	renderedText: string;
	renderedHash: string;
	econsent: 'checkbox' | 'notice' | '';
	ip: string | null;
	userAgent: string | null;
	counterparty: string;
	governingLaw: string;
};

/** Record a signature; an earlier active one from the same person is marked superseded. */
export async function addSignature(
	db: any,
	s: {
		release: Pick<Release, 'id' | 'guildId'>;
		userId: string;
		version: ReleaseVersion;
		now: number;
		expiresAt: number;
		method: string;
		source: 'discord' | 'web';
		signedName: string | null;
		fieldValues: Record<string, string>;
		evidence?: SignatureEvidence;
	}
): Promise<number> {
	const ev = s.evidence;
	await db
		.prepare(
			`UPDATE release_signatures SET status = 'superseded'
			 WHERE release_id = ? AND user_id = ? AND status = 'active'`
		)
		.bind(s.release.id, s.userId)
		.run();
	const res = await db
		.prepare(
			`INSERT INTO release_signatures
			 (release_id, guild_id, user_id, version_id, version, text_hash, signed_at, expires_at,
			  status, method, source, signed_name, field_values,
			  username, display_name, rendered_text, rendered_hash, econsent, ip, user_agent,
			  counterparty, governing_law)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			s.release.id,
			s.release.guildId,
			s.userId,
			s.version.id,
			s.version.version,
			s.version.textHash,
			s.now,
			s.expiresAt,
			s.method,
			s.source,
			s.signedName,
			JSON.stringify(s.fieldValues),
			ev?.username ?? null,
			ev?.displayName ?? null,
			ev?.renderedText ?? null,
			ev?.renderedHash ?? null,
			ev?.econsent ?? '',
			ev?.ip ?? null,
			ev?.userAgent ?? null,
			ev?.counterparty ?? '',
			ev?.governingLaw ?? ''
		)
		.run();
	return Number(res.meta?.last_row_id);
}

export async function revokeSignature(
	db: any,
	releaseId: number,
	userId: string,
	by: string,
	reason: string | null,
	now: number
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE release_signatures SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ?
			 WHERE release_id = ? AND user_id = ? AND status = 'active'`
		)
		.bind(now, by, reason, releaseId, userId)
		.run();
	return Number(res.meta?.changes ?? 0) > 0;
}

export async function listSignatures(
	db: any,
	releaseId: number,
	opts: { status?: string; limit?: number; offset?: number } = {}
): Promise<Signature[]> {
	const where = opts.status ? 'AND status = ?' : '';
	const args: unknown[] = [releaseId];
	if (opts.status) args.push(opts.status);
	const { results } = await db
		.prepare(
			`SELECT * FROM release_signatures WHERE release_id = ? ${where}
			 ORDER BY id DESC LIMIT ? OFFSET ?`
		)
		.bind(...args, opts.limit ?? 200, opts.offset ?? 0)
		.all();
	return (results ?? []).map(rowToSignature);
}

export async function countSignatures(db: any, releaseId: number): Promise<number> {
	const r = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM release_signatures WHERE release_id = ? AND status = 'active'`
		)
		.bind(releaseId)
		.first();
	return Number(r?.n ?? 0);
}

/** Active signatures that have not lapsed by date, for people in the cleared roster. */
export async function listActiveUserIds(db: any, releaseId: number): Promise<string[]> {
	const { results } = await db
		.prepare(
			`SELECT DISTINCT user_id FROM release_signatures WHERE release_id = ? AND status = 'active'`
		)
		.bind(releaseId)
		.all();
	return (results ?? []).map((r: any) => String(r.user_id));
}

// ---- Invites ----

export async function addInvite(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	userId: string,
	by: string,
	now: number
): Promise<{ ok: true } | { ok: false; error: string }> {
	const n = await db
		.prepare('SELECT COUNT(*) AS n FROM release_invites WHERE release_id = ?')
		.bind(release.id)
		.first();
	if (Number(n?.n ?? 0) >= LIMITS.invites)
		return { ok: false, error: `A release can hold ${LIMITS.invites} invites.` };
	await db
		.prepare(
			`INSERT INTO release_invites (release_id, guild_id, user_id, invited_by, created_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(release_id, user_id) DO UPDATE SET invited_by = excluded.invited_by,
			   created_at = excluded.created_at, used_at = NULL`
		)
		.bind(release.id, release.guildId, userId, by, now)
		.run();
	return { ok: true };
}

export async function hasInvite(db: any, releaseId: number, userId: string): Promise<boolean> {
	const r = await db
		.prepare('SELECT 1 AS x FROM release_invites WHERE release_id = ? AND user_id = ?')
		.bind(releaseId, userId)
		.first();
	return !!r;
}

export async function listInvites(db: any, releaseId: number) {
	const { results } = await db
		.prepare(
			'SELECT user_id, invited_by, created_at, used_at FROM release_invites WHERE release_id = ? ORDER BY created_at DESC'
		)
		.bind(releaseId)
		.all();
	return (results ?? []).map((r: any) => ({
		userId: String(r.user_id),
		invitedBy: nullable(r.invited_by),
		createdAt: Number(r.created_at),
		usedAt: nullableNumber(r.used_at),
	}));
}

export async function markInviteUsed(db: any, releaseId: number, userId: string, now: number) {
	await db
		.prepare('UPDATE release_invites SET used_at = ? WHERE release_id = ? AND user_id = ?')
		.bind(now, releaseId, userId)
		.run();
}

export async function removeInvite(db: any, releaseId: number, userId: string) {
	await db
		.prepare('DELETE FROM release_invites WHERE release_id = ? AND user_id = ?')
		.bind(releaseId, userId)
		.run();
}

// ---- Sessions ----

export type ReleaseSession = {
	id: number;
	releaseId: number;
	title: string;
	startedAt: number;
	endedAt: number | null;
	startedBy: string | null;
	record: boolean;
};

const rowToSession = (r: any): ReleaseSession => ({
	id: Number(r.id),
	releaseId: Number(r.release_id),
	title: r.title ?? '',
	startedAt: Number(r.started_at),
	endedAt: nullableNumber(r.ended_at),
	startedBy: nullable(r.started_by),
	record: !!r.record,
});

export async function liveSession(db: any, releaseId: number): Promise<ReleaseSession | null> {
	const r = await db
		.prepare(
			'SELECT * FROM release_sessions WHERE release_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1'
		)
		.bind(releaseId)
		.first();
	return r ? rowToSession(r) : null;
}

export async function getSession(db: any, id: number): Promise<ReleaseSession | null> {
	const r = await db.prepare('SELECT * FROM release_sessions WHERE id = ?').bind(id).first();
	return r ? rowToSession(r) : null;
}

export async function startSession(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	title: string,
	by: string,
	record: boolean,
	now: number
): Promise<ReleaseSession | null> {
	if (await liveSession(db, release.id)) return null;
	const res = await db
		.prepare(
			`INSERT INTO release_sessions (release_id, guild_id, title, started_at, started_by, record)
			 VALUES (?, ?, ?, ?, ?, ?)`
		)
		.bind(
			release.id,
			release.guildId,
			title.slice(0, LIMITS.titleLength),
			now,
			by,
			record ? 1 : 0
		)
		.run();
	return getSession(db, Number(res.meta?.last_row_id));
}

export async function endSession(db: any, sessionId: number, by: string, now: number) {
	await db
		.prepare(
			'UPDATE release_sessions SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at IS NULL'
		)
		.bind(now, by, sessionId)
		.run();
}

export async function listSessions(
	db: any,
	releaseId: number,
	limit = 20
): Promise<ReleaseSession[]> {
	const { results } = await db
		.prepare('SELECT * FROM release_sessions WHERE release_id = ? ORDER BY id DESC LIMIT ?')
		.bind(releaseId, limit)
		.all();
	return (results ?? []).map(rowToSession);
}

// ---- Admissions ----

export type Admission = {
	releaseId: number;
	sessionId: number;
	userId: string;
	status: 'waiting' | 'approved' | 'admitted' | 'declined';
	decidedBy: string | null;
	decidedAt: number | null;
	reason: string | null;
	waitingSince: number;
};

const rowToAdmission = (r: any): Admission => ({
	releaseId: Number(r.release_id),
	sessionId: Number(r.session_id),
	userId: String(r.user_id),
	status: r.status,
	decidedBy: nullable(r.decided_by),
	decidedAt: nullableNumber(r.decided_at),
	reason: nullable(r.reason),
	waitingSince: Number(r.waiting_since),
});

export async function getAdmission(
	db: any,
	releaseId: number,
	sessionId: number,
	userId: string
): Promise<Admission | null> {
	const r = await db
		.prepare(
			'SELECT * FROM release_admissions WHERE release_id = ? AND session_id = ? AND user_id = ?'
		)
		.bind(releaseId, sessionId, userId)
		.first();
	return r ? rowToAdmission(r) : null;
}

/** Put a guest in the queue. A guest who already has a decision keeps it. */
export async function markWaiting(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	sessionId: number,
	userId: string,
	now: number
): Promise<{ admission: Admission; isNew: boolean }> {
	const existing = await getAdmission(db, release.id, sessionId, userId);
	if (existing) return { admission: existing, isNew: false };
	await db
		.prepare(
			`INSERT INTO release_admissions (release_id, guild_id, session_id, user_id, status, waiting_since)
			 VALUES (?, ?, ?, ?, 'waiting', ?)`
		)
		.bind(release.id, release.guildId, sessionId, userId, now)
		.run();
	return { admission: (await getAdmission(db, release.id, sessionId, userId))!, isNew: true };
}

export async function decideAdmission(
	db: any,
	release: Pick<Release, 'id' | 'guildId'>,
	sessionId: number,
	userId: string,
	status: Admission['status'],
	by: string,
	reason: string | null,
	now: number
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO release_admissions
			 (release_id, guild_id, session_id, user_id, status, decided_by, decided_at, reason, waiting_since)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(release_id, session_id, user_id) DO UPDATE SET
			   status = excluded.status, decided_by = excluded.decided_by,
			   decided_at = excluded.decided_at, reason = excluded.reason`
		)
		.bind(release.id, release.guildId, sessionId, userId, status, by, now, reason, now)
		.run();
}

export async function listAdmissions(
	db: any,
	releaseId: number,
	sessionId: number,
	status?: Admission['status']
): Promise<Admission[]> {
	const { results } = await db
		.prepare(
			`SELECT * FROM release_admissions WHERE release_id = ? AND session_id = ?
			 ${status ? 'AND status = ?' : ''} ORDER BY waiting_since`
		)
		.bind(...[releaseId, sessionId, ...(status ? [status] : [])])
		.all();
	return (results ?? []).map(rowToAdmission);
}

export async function clearAdmissions(db: any, releaseId: number, sessionId: number) {
	await db
		.prepare('DELETE FROM release_admissions WHERE release_id = ? AND session_id = ?')
		.bind(releaseId, sessionId)
		.run();
}

// ---- Audit ----

export async function audit(
	db: any,
	e: {
		guildId: string;
		releaseId?: number | null;
		userId?: string | null;
		actorId?: string | null;
		action: string;
		detail?: string | null;
		now?: number;
	}
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO release_audit (guild_id, release_id, user_id, actor_id, action, detail, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			e.guildId,
			e.releaseId ?? null,
			e.userId ?? null,
			e.actorId ?? null,
			e.action,
			e.detail ? e.detail.slice(0, 500) : null,
			e.now ?? nowSeconds()
		)
		.run();
}

export async function listAudit(db: any, guildId: string, limit = 100, releaseId?: number) {
	const { results } = await db
		.prepare(
			`SELECT * FROM release_audit WHERE guild_id = ? ${releaseId ? 'AND release_id = ?' : ''}
			 ORDER BY id DESC LIMIT ?`
		)
		.bind(...[guildId, ...(releaseId ? [releaseId] : []), limit])
		.all();
	return (results ?? []).map((r: any) => ({
		id: Number(r.id),
		releaseId: nullableNumber(r.release_id),
		userId: nullable(r.user_id),
		actorId: nullable(r.actor_id),
		action: String(r.action),
		detail: nullable(r.detail),
		createdAt: Number(r.created_at),
	}));
}

/** Remove signatures that stopped counting longer ago than the server's retention. */
export async function pruneSignatures(
	db: any,
	guildId: string,
	retentionDays: number,
	now: number
) {
	const cutoff = now - retentionDays * 86400;
	await db
		.prepare(
			`DELETE FROM release_signatures WHERE guild_id = ? AND (
			   (status <> 'active' AND COALESCE(revoked_at, signed_at) < ?) OR
			   (status = 'active' AND expires_at <> 0 AND expires_at < ?))`
		)
		.bind(guildId, cutoff, cutoff)
		.run();
}

export async function getSignature(
	db: any,
	guildId: string,
	id: number
): Promise<Signature | null> {
	const r = await db
		.prepare('SELECT * FROM release_signatures WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToSignature(r) : null;
}

/**
 * Signatures whose stored hash (of the text shown, or of the version) is `hash`. For the public
 * verification page, which shows no personal data, so only a 64-hex hash is accepted.
 */
export async function findSignaturesByHash(db: any, hash: string): Promise<Signature[]> {
	if (!/^[0-9a-f]{64}$/.test(hash)) return [];
	const { results } = await db
		.prepare(
			'SELECT * FROM release_signatures WHERE rendered_hash = ? ORDER BY id DESC LIMIT 20'
		)
		.bind(hash)
		.all();
	return (results || []).map(rowToSignature);
}

/** The newest signature a person has made on a release, whatever its status. */
export async function latestSignatureOf(
	db: any,
	releaseId: number,
	userId: string
): Promise<Signature | null> {
	const r = await db
		.prepare(
			'SELECT * FROM release_signatures WHERE release_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1'
		)
		.bind(releaseId, userId)
		.first();
	return r ? rowToSignature(r) : null;
}

/** Note that a signer withdrew consent to electronic records. The signature stays as it was. */
export async function withdrawConsent(
	db: any,
	releaseId: number,
	userId: string,
	now: number
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE release_signatures SET consent_withdrawn_at = ?
			 WHERE release_id = ? AND user_id = ? AND consent_withdrawn_at IS NULL`
		)
		.bind(now, releaseId, userId)
		.run();
	return Number(res.meta?.changes ?? 0) > 0;
}
