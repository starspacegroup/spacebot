/** Contracts: storage. See migration 0131 and docs/contracts.md. All rules live in contracts/engine.ts. */

import type {
	ContractInput,
	ContractStatus,
	FieldInput,
	FieldKind,
	SignerInput,
	SignerStatus,
} from '../contracts/engine.js';

export const now = () => Math.floor(Date.now() / 1000);

export interface Contract {
	id: number;
	guildId: string;
	title: string;
	body: string;
	message: string;
	counterparty: string;
	governingLaw: string;
	order: 'parallel' | 'sequential';
	expiryDays: number | null;
	reminderDays: number;
	captureNetwork: boolean;
	notifyChannelId: string | null;
	status: ContractStatus;
	bodyHash: string | null;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
	sentAt: number | null;
	expiresAt: number | null;
	completedAt: number | null;
	closedAt: number | null;
	closedReason: string | null;
}

export interface Signer {
	id: number;
	contractId: number;
	position: number;
	name: string;
	roleLabel: string;
	discordUserId: string | null;
	requireLogin: boolean;
	tokenHash: string | null;
	status: SignerStatus;
	notifiedAt: number | null;
	viewedAt: number | null;
	signedAt: number | null;
	declinedAt: number | null;
	declineReason: string | null;
	lastRemindedAt: number | null;
	reminders: number;
	signedName: string | null;
	values: Record<string, string>;
	renderedText: string | null;
	renderedHash: string | null;
	econsent: string;
	ip: string | null;
	userAgent: string | null;
	loginUserId: string | null;
}

export interface Field extends FieldInput {
	id: number;
}

export interface ContractEvent {
	id: number;
	contractId: number;
	signerId: number | null;
	actorId: string | null;
	action: string;
	detail: string | null;
	ip: string | null;
	createdAt: number;
}

export interface Template {
	id: number;
	guildId: string;
	name: string;
	input: ContractInput;
	createdAt: number;
}

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function rowToContract(r: any): Contract {
	return {
		id: Number(r.id),
		guildId: String(r.guild_id),
		title: String(r.title),
		body: String(r.body ?? ''),
		message: String(r.message ?? ''),
		counterparty: String(r.counterparty ?? ''),
		governingLaw: String(r.governing_law ?? ''),
		order: r.signing_order === 'sequential' ? 'sequential' : 'parallel',
		expiryDays: n(r.expiry_days),
		reminderDays: Number(r.reminder_days ?? 0),
		captureNetwork: !!r.capture_network,
		notifyChannelId: s(r.notify_channel_id),
		status: r.status,
		bodyHash: s(r.body_hash),
		createdBy: String(r.created_by),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
		sentAt: n(r.sent_at),
		expiresAt: n(r.expires_at),
		completedAt: n(r.completed_at),
		closedAt: n(r.closed_at),
		closedReason: s(r.closed_reason),
	};
}

function rowToSigner(r: any): Signer {
	let values: Record<string, string> = {};
	try {
		values = r.values_json ? JSON.parse(r.values_json) : {};
	} catch {
		values = {};
	}
	return {
		id: Number(r.id),
		contractId: Number(r.contract_id),
		position: Number(r.position),
		name: String(r.name),
		roleLabel: String(r.role_label ?? ''),
		discordUserId: s(r.discord_user_id),
		requireLogin: !!r.require_login,
		tokenHash: s(r.token_hash),
		status: r.status,
		notifiedAt: n(r.notified_at),
		viewedAt: n(r.viewed_at),
		signedAt: n(r.signed_at),
		declinedAt: n(r.declined_at),
		declineReason: s(r.decline_reason),
		lastRemindedAt: n(r.last_reminded_at),
		reminders: Number(r.reminders ?? 0),
		signedName: s(r.signed_name),
		values,
		renderedText: s(r.rendered_text),
		renderedHash: s(r.rendered_hash),
		econsent: String(r.econsent ?? ''),
		ip: s(r.ip),
		userAgent: s(r.user_agent),
		loginUserId: s(r.login_user_id),
	};
}

function rowToField(r: any): Field {
	let options: string[] = [];
	try {
		options = r.options_json ? JSON.parse(r.options_json) : [];
	} catch {
		options = [];
	}
	return {
		id: Number(r.id),
		signerPosition: Number(r.signer_position),
		key: String(r.key),
		label: String(r.label),
		kind: r.kind as FieldKind,
		required: !!r.required,
		options,
	};
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export async function countContracts(db: any, guildId: string): Promise<number> {
	const r = await db
		.prepare('SELECT COUNT(*) AS c FROM contracts WHERE guild_id = ?')
		.bind(guildId)
		.first();
	return Number(r?.c ?? 0);
}

export async function getContract(db: any, guildId: string, id: number): Promise<Contract | null> {
	const r = await db
		.prepare('SELECT * FROM contracts WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToContract(r) : null;
}

/** By id alone, for the public signing page, which knows the contract only through a signer's link. */
export async function getContractById(db: any, id: number): Promise<Contract | null> {
	const r = await db.prepare('SELECT * FROM contracts WHERE id = ?').bind(id).first();
	return r ? rowToContract(r) : null;
}

export interface ListOptions {
	status?: string;
	q?: string;
	limit?: number;
	offset?: number;
}

export async function listContracts(db: any, guildId: string, o: ListOptions = {}) {
	const where = ['c.guild_id = ?'];
	const args: unknown[] = [guildId];
	if (o.status) {
		where.push('c.status = ?');
		args.push(o.status);
	}
	if (o.q) {
		where.push(
			`(c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM contract_signers x WHERE x.contract_id = c.id AND x.name LIKE ? ESCAPE '\\'))`
		);
		const like = `%${o.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
		args.push(like, like);
	}
	const { results } = await db
		.prepare(
			`SELECT c.*,
			   (SELECT COUNT(*) FROM contract_signers x WHERE x.contract_id = c.id) AS signer_count,
			   (SELECT COUNT(*) FROM contract_signers x WHERE x.contract_id = c.id AND x.status = 'signed') AS signed_count
			 FROM contracts c WHERE ${where.join(' AND ')} ORDER BY c.id DESC LIMIT ? OFFSET ?`
		)
		.bind(...args, o.limit ?? 50, o.offset ?? 0)
		.all();
	return (results || []).map((r: any) => ({
		...rowToContract(r),
		signerCount: Number(r.signer_count),
		signedCount: Number(r.signed_count),
	}));
}

/** Counts per status, for the filter tabs. */
export async function statusCounts(db: any, guildId: string): Promise<Record<string, number>> {
	const { results } = await db
		.prepare('SELECT status, COUNT(*) AS c FROM contracts WHERE guild_id = ? GROUP BY status')
		.bind(guildId)
		.all();
	const out: Record<string, number> = {};
	for (const r of results || []) out[String((r as any).status)] = Number((r as any).c);
	return out;
}

async function writeParts(db: any, contractId: number, input: ContractInput) {
	await db.prepare('DELETE FROM contract_signers WHERE contract_id = ?').bind(contractId).run();
	await db.prepare('DELETE FROM contract_fields WHERE contract_id = ?').bind(contractId).run();
	for (const [i, sg] of input.signers.entries())
		await db
			.prepare(
				`INSERT INTO contract_signers (contract_id, position, name, role_label, discord_user_id, require_login)
				 VALUES (?, ?, ?, ?, ?, ?)`
			)
			.bind(contractId, i, sg.name, sg.roleLabel, sg.discordUserId, sg.requireLogin ? 1 : 0)
			.run();
	for (const [i, f] of input.fields.entries())
		await db
			.prepare(
				`INSERT INTO contract_fields (contract_id, position, signer_position, key, label, kind, required, options_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				contractId,
				i,
				f.signerPosition,
				f.key,
				f.label,
				f.kind,
				f.required ? 1 : 0,
				f.options.length ? JSON.stringify(f.options) : null
			)
			.run();
}

export async function createContract(
	db: any,
	guildId: string,
	input: ContractInput,
	userId: string
): Promise<number> {
	const t = now();
	const res = await db
		.prepare(
			`INSERT INTO contracts (guild_id, title, body, message, counterparty, governing_law, signing_order,
			   expiry_days, reminder_days, capture_network, notify_channel_id, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			guildId,
			input.title,
			input.body,
			input.message,
			input.counterparty,
			input.governingLaw,
			input.order,
			input.expiryDays,
			input.reminderDays,
			input.captureNetwork ? 1 : 0,
			input.notifyChannelId,
			userId,
			t,
			t
		)
		.run();
	const id = Number(res?.meta?.last_row_id);
	await writeParts(db, id, input);
	return id;
}

/** Replace a draft's content. A sent contract is never edited: the update matches drafts only. */
export async function updateDraft(
	db: any,
	guildId: string,
	id: number,
	input: ContractInput
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contracts SET title = ?, body = ?, message = ?, counterparty = ?, governing_law = ?, signing_order = ?,
			   expiry_days = ?, reminder_days = ?, capture_network = ?, notify_channel_id = ?, updated_at = ?
			 WHERE guild_id = ? AND id = ? AND status = 'draft'`
		)
		.bind(
			input.title,
			input.body,
			input.message,
			input.counterparty,
			input.governingLaw,
			input.order,
			input.expiryDays,
			input.reminderDays,
			input.captureNetwork ? 1 : 0,
			input.notifyChannelId,
			now(),
			guildId,
			id
		)
		.run();
	if (!(res?.meta?.changes > 0)) return false;
	await writeParts(db, id, input);
	return true;
}

/** Only a draft can be deleted: anything sent is evidence, and is voided instead. */
export async function deleteDraft(db: any, guildId: string, id: number): Promise<boolean> {
	const res = await db
		.prepare(`DELETE FROM contracts WHERE guild_id = ? AND id = ? AND status = 'draft'`)
		.bind(guildId, id)
		.run();
	if (!(res?.meta?.changes > 0)) return false;
	await db.prepare('DELETE FROM contract_signers WHERE contract_id = ?').bind(id).run();
	await db.prepare('DELETE FROM contract_fields WHERE contract_id = ?').bind(id).run();
	await db.prepare('DELETE FROM contract_events WHERE contract_id = ?').bind(id).run();
	return true;
}

/** draft to sent, once: the text is frozen by its hash and the clock starts. */
export async function markSent(
	db: any,
	id: number,
	bodyHash: string,
	sentAt: number,
	expiresAt: number | null
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contracts SET status = 'sent', body_hash = ?, sent_at = ?, expires_at = ?, updated_at = ? WHERE id = ? AND status = 'draft'`
		)
		.bind(bodyHash, sentAt, expiresAt, sentAt, id)
		.run();
	return res?.meta?.changes > 0;
}

/** Move a sent contract to a closing status. Matches `sent` only, so it can happen once. */
export async function closeContract(
	db: any,
	id: number,
	status: ContractStatus,
	at: number,
	reason: string | null = null
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contracts SET status = ?, closed_at = ?, completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END,
			   closed_reason = ?, updated_at = ? WHERE id = ? AND status = 'sent'`
		)
		.bind(status, at, status, at, reason, at, id)
		.run();
	return res?.meta?.changes > 0;
}

// ---------------------------------------------------------------------------
// Signers and fields
// ---------------------------------------------------------------------------

export async function listSigners(db: any, contractId: number): Promise<Signer[]> {
	const { results } = await db
		.prepare('SELECT * FROM contract_signers WHERE contract_id = ? ORDER BY position')
		.bind(contractId)
		.all();
	return (results || []).map(rowToSigner);
}

export async function listFields(db: any, contractId: number): Promise<Field[]> {
	const { results } = await db
		.prepare('SELECT * FROM contract_fields WHERE contract_id = ? ORDER BY position')
		.bind(contractId)
		.all();
	return (results || []).map(rowToField);
}

export async function getSignerByTokenHash(db: any, tokenHash: string): Promise<Signer | null> {
	const r = await db
		.prepare(
			'SELECT * FROM contract_signers WHERE token_hash = ? OR prev_token_hash = ? OR first_token_hash = ?'
		)
		.bind(tokenHash, tokenHash, tokenHash)
		.first();
	return r ? rowToSigner(r) : null;
}

/**
 * Give a signer a new link. `keepPrevious` leaves the one before it working too (a reminder or the
 * next signer's turn); without it every older link stops, which is what "new link" is for.
 */
export async function setSignerToken(
	db: any,
	signerId: number,
	tokenHash: string,
	keepPrevious = false
): Promise<void> {
	await db
		.prepare(
			keepPrevious
				? `UPDATE contract_signers SET first_token_hash = COALESCE(first_token_hash, token_hash),
				     prev_token_hash = CASE WHEN token_hash = COALESCE(first_token_hash, token_hash) THEN prev_token_hash ELSE token_hash END,
				     token_hash = ? WHERE id = ?`
				: 'UPDATE contract_signers SET first_token_hash = NULL, prev_token_hash = NULL, token_hash = ? WHERE id = ?'
		)
		.bind(tokenHash, signerId)
		.run();
}

export async function markNotified(db: any, signerId: number, at: number): Promise<void> {
	await db
		.prepare('UPDATE contract_signers SET notified_at = COALESCE(notified_at, ?) WHERE id = ?')
		.bind(at, signerId)
		.run();
}

export async function markReminded(db: any, signerId: number, at: number): Promise<void> {
	await db
		.prepare(
			'UPDATE contract_signers SET last_reminded_at = ?, reminders = reminders + 1 WHERE id = ?'
		)
		.bind(at, signerId)
		.run();
}

/** The first time a signer opens their link. Returns true only that once. */
export async function markViewed(db: any, signerId: number, at: number): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contract_signers SET status = 'viewed', viewed_at = ? WHERE id = ? AND status = 'pending'`
		)
		.bind(at, signerId)
		.run();
	return res?.meta?.changes > 0;
}

export interface SignedEvidence {
	signedName: string;
	values: Record<string, string>;
	renderedText: string;
	renderedHash: string;
	econsent: string;
	ip: string | null;
	userAgent: string | null;
	loginUserId: string | null;
}

/** Written once. Matches a signer who has not signed or declined, so a second submit changes nothing. */
export async function recordSigned(
	db: any,
	signerId: number,
	at: number,
	e: SignedEvidence
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contract_signers SET status = 'signed', signed_at = ?, signed_name = ?, values_json = ?, rendered_text = ?,
			   rendered_hash = ?, econsent = ?, ip = ?, user_agent = ?, login_user_id = ?
			 WHERE id = ? AND status IN ('pending', 'viewed') AND EXISTS (SELECT 1 FROM contracts c WHERE c.id = contract_id AND c.status = 'sent')`
		)
		.bind(
			at,
			e.signedName,
			JSON.stringify(e.values),
			e.renderedText,
			e.renderedHash,
			e.econsent,
			e.ip,
			e.userAgent,
			e.loginUserId,
			signerId
		)
		.run();
	return res?.meta?.changes > 0;
}

export async function recordDeclined(
	db: any,
	signerId: number,
	at: number,
	reason: string | null
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE contract_signers SET status = 'declined', declined_at = ?, decline_reason = ? WHERE id = ? AND status IN ('pending', 'viewed') AND EXISTS (SELECT 1 FROM contracts c WHERE c.id = contract_id AND c.status = 'sent')`
		)
		.bind(at, reason, signerId)
		.run();
	return res?.meta?.changes > 0;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export async function addEvent(
	db: any,
	e: {
		guildId: string;
		contractId: number;
		signerId?: number | null;
		actorId?: string | null;
		action: string;
		detail?: string | null;
		ip?: string | null;
		at?: number;
	}
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO contract_events (guild_id, contract_id, signer_id, actor_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			e.guildId,
			e.contractId,
			e.signerId ?? null,
			e.actorId ?? null,
			e.action,
			e.detail ?? null,
			e.ip ?? null,
			e.at ?? now()
		)
		.run();
}

export async function listEvents(db: any, contractId: number): Promise<ContractEvent[]> {
	const { results } = await db
		.prepare('SELECT * FROM contract_events WHERE contract_id = ? ORDER BY id')
		.bind(contractId)
		.all();
	return (results || []).map((r: any) => ({
		id: Number(r.id),
		contractId: Number(r.contract_id),
		signerId: n(r.signer_id),
		actorId: s(r.actor_id),
		action: String(r.action),
		detail: s(r.detail),
		ip: s(r.ip),
		createdAt: Number(r.created_at),
	}));
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/** Sent contracts that could need attention: past their expiry, or with reminders switched on. */
export async function sweepCandidates(db: any, at: number, limit = 100): Promise<Contract[]> {
	// Only contracts with something to do: past their deadline, or a signer whose reminder is due.
	const { results } = await db
		.prepare(
			`SELECT * FROM contracts c WHERE c.status = 'sent' AND (
			   (c.expires_at IS NOT NULL AND c.expires_at <= ?1)
			   OR (c.reminder_days > 0 AND EXISTS (
			     SELECT 1 FROM contract_signers x WHERE x.contract_id = c.id AND x.status IN ('pending', 'viewed')
			       AND x.notified_at IS NOT NULL AND x.discord_user_id IS NOT NULL AND x.reminders < ?2
			       AND COALESCE(x.last_reminded_at, x.notified_at) + c.reminder_days * 86400 <= ?1)))
			 ORDER BY c.id LIMIT ?3`
		)
		.bind(at, 3, limit)
		.all();
	return (results || []).map(rowToContract);
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** A contract signature found by the hash of the text that signer was shown. */
export async function findContractSignaturesByHash(db: any, hash: string) {
	if (!/^[0-9a-f]{64}$/.test(hash)) return [];
	const text = await db
		.prepare(
			`SELECT id, guild_id, title, status, COALESCE(completed_at, sent_at) AS at FROM contracts WHERE body_hash = ? AND status != 'draft' ORDER BY id DESC LIMIT 20`
		)
		.bind(hash)
		.all();
	const byText = (text.results || []).map((r: any) => ({
		signedAt: Number(r.at),
		title: String(r.title),
		guildId: String(r.guild_id),
		contractStatus: String(r.status),
		contractId: Number(r.id),
	}));
	const { results } = await db
		.prepare(
			`SELECT x.signed_at, x.position, c.title, c.guild_id, c.status, c.id AS contract_id
			 FROM contract_signers x JOIN contracts c ON c.id = x.contract_id
			 WHERE x.rendered_hash = ? AND x.status = 'signed' ORDER BY x.id DESC LIMIT 20`
		)
		.bind(hash)
		.all();
	return [
		...byText,
		...(results || []).map((r: any) => ({
			signedAt: Number(r.signed_at),
			title: String(r.title),
			guildId: String(r.guild_id),
			contractStatus: String(r.status),
			contractId: Number(r.contract_id),
		})),
	];
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export async function listTemplates(db: any, guildId: string): Promise<Template[]> {
	const { results } = await db
		.prepare('SELECT * FROM contract_templates WHERE guild_id = ? ORDER BY name')
		.bind(guildId)
		.all();
	return (results || []).map((r: any) => rowToTemplate(r));
}

export async function getTemplate(db: any, guildId: string, id: number): Promise<Template | null> {
	const r = await db
		.prepare('SELECT * FROM contract_templates WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToTemplate(r) : null;
}

function rowToTemplate(r: any): Template {
	const parse = (v: unknown): any[] => {
		try {
			const a = JSON.parse(String(v ?? '[]'));
			return Array.isArray(a) ? a : [];
		} catch {
			return [];
		}
	};
	const slots = parse(r.slots_json);
	const fields = parse(r.fields_json);
	return {
		id: Number(r.id),
		guildId: String(r.guild_id),
		name: String(r.name),
		createdAt: Number(r.created_at),
		input: {
			title: String(r.title),
			body: String(r.body ?? ''),
			message: String(r.message ?? ''),
			counterparty: String(r.counterparty ?? ''),
			governingLaw: String(r.governing_law ?? ''),
			order: r.signing_order === 'sequential' ? 'sequential' : 'parallel',
			expiryDays: n(r.expiry_days),
			reminderDays: Number(r.reminder_days ?? 0),
			captureNetwork: !!r.capture_network,
			notifyChannelId: null,
			// A template keeps the roles, not the people.
			signers: slots.map(
				(x: any) =>
					({
						name: String(x.role_label || 'Signer'),
						roleLabel: String(x.role_label ?? ''),
						discordUserId: null,
						requireLogin: false,
					}) as SignerInput
			),
			fields: fields.map(
				(f: any) =>
					({
						signerPosition: Number(f.signer_position ?? -1),
						key: String(f.key),
						label: String(f.label),
						kind: f.kind,
						required: f.required !== false,
						options: Array.isArray(f.options) ? f.options : [],
					}) as FieldInput
			),
		},
	};
}

export async function countTemplates(db: any, guildId: string): Promise<number> {
	const r = await db
		.prepare('SELECT COUNT(*) AS c FROM contract_templates WHERE guild_id = ?')
		.bind(guildId)
		.first();
	return Number(r?.c ?? 0);
}

export async function saveTemplate(
	db: any,
	guildId: string,
	name: string,
	input: ContractInput,
	userId: string
): Promise<number> {
	const slots = input.signers.map((sg) => ({ role_label: sg.roleLabel || sg.name }));
	const fields = input.fields.map((f) => ({
		signer_position: f.signerPosition,
		key: f.key,
		label: f.label,
		kind: f.kind,
		required: f.required,
		options: f.options,
	}));
	const res = await db
		.prepare(
			`INSERT INTO contract_templates (guild_id, name, title, body, message, counterparty, governing_law, signing_order,
			   expiry_days, reminder_days, capture_network, slots_json, fields_json, created_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			guildId,
			name,
			input.title,
			input.body,
			input.message,
			input.counterparty,
			input.governingLaw,
			input.order,
			input.expiryDays,
			input.reminderDays,
			input.captureNetwork ? 1 : 0,
			JSON.stringify(slots),
			JSON.stringify(fields),
			userId,
			now()
		)
		.run();
	return Number(res?.meta?.last_row_id);
}

export async function deleteTemplate(db: any, guildId: string, id: number): Promise<void> {
	await db
		.prepare('DELETE FROM contract_templates WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.run();
}

/** The contract's content as the input that made it, for "duplicate" and "save as template". */
export function contractToInput(c: Contract, signers: Signer[], fields: Field[]): ContractInput {
	return {
		title: c.title,
		body: c.body,
		message: c.message,
		counterparty: c.counterparty,
		governingLaw: c.governingLaw,
		order: c.order,
		expiryDays: c.expiryDays,
		reminderDays: c.reminderDays,
		captureNetwork: c.captureNetwork,
		notifyChannelId: c.notifyChannelId,
		signers: signers.map((sg) => ({
			name: sg.name,
			roleLabel: sg.roleLabel,
			discordUserId: sg.discordUserId,
			requireLogin: sg.requireLogin,
		})),
		fields: fields.map(({ id: _id, ...f }) => f),
	};
}
