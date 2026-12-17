/**
 * Contracts: the rules. No database and no network, so every rule here is checked by a test.
 *
 * A contract has a title and a text, one or more signers and some fields. It is a draft until it
 * is sent; a sent contract's text never changes. Each signer has a secret link. In `sequential`
 * order only the first signer who has not signed may sign; in `parallel` everyone may.
 */

import { fillVariables, hashText } from '../releases/engine.js';

export { hashText };

export const LIMITS = {
	contractsPerServer: 500,
	signersPerContract: 20,
	fieldsPerContract: 40,
	bodyChars: 50_000,
	titleChars: 120,
	messageChars: 1000,
	nameChars: 80,
	labelChars: 80,
	templatesPerServer: 50,
	maxReminders: 3,
	maxExpiryDays: 365,
	maxReminderDays: 30,
	dropdownOptions: 20,
	valueChars: 500,
} as const;

export const FIELD_KINDS = ['text', 'checkbox', 'dropdown', 'date', 'initials'] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];
export const ORDERS = ['parallel', 'sequential'] as const;
export type Order = (typeof ORDERS)[number];
export const CONTRACT_STATUSES = [
	'draft',
	'sent',
	'completed',
	'declined',
	'voided',
	'expired',
] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];
export type SignerStatus = 'pending' | 'viewed' | 'signed' | 'declined';

export interface FieldInput {
	/** The signer's position this is for, or -1 for every signer. */
	signerPosition: number;
	key: string;
	label: string;
	kind: FieldKind;
	required: boolean;
	options: string[];
}

export interface SignerInput {
	name: string;
	roleLabel: string;
	discordUserId: string | null;
	requireLogin: boolean;
}

export interface ContractInput {
	title: string;
	body: string;
	message: string;
	counterparty: string;
	governingLaw: string;
	order: Order;
	expiryDays: number | null;
	reminderDays: number;
	captureNetwork: boolean;
	notifyChannelId: string | null;
	signers: SignerInput[];
	fields: FieldInput[];
}

const clean = (v: unknown, max: number) =>
	String(v ?? '')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
		.trim()
		.slice(0, max);
const line = (v: unknown, max: number) => clean(v, max).replace(/\s+/g, ' ');
const snowflake = (v: unknown) =>
	/^\d{17,20}$/.test(String(v ?? '').trim()) ? String(v).trim() : null;
const intIn = (v: unknown, min: number, max: number): number | null => {
	if (v === null || v === undefined || String(v).trim() === '') return null;
	const n = Math.floor(Number(v));
	return Number.isFinite(n) && n >= min && n <= max ? n : NaN;
};

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/**
 * Read a contract from raw form values. A draft may be unfinished (no text, no signers yet);
 * `forSend` is checked again by `readyToSend`.
 */
export function checkContract(raw: any): Checked<ContractInput> {
	const errors: string[] = [];
	const title = line(raw?.title, LIMITS.titleChars);
	if (!title) errors.push('Give the contract a title.');
	const body = clean(raw?.body, LIMITS.bodyChars + 1);
	if (body.length > LIMITS.bodyChars)
		errors.push(`The text is longer than ${LIMITS.bodyChars} characters.`);

	const order: Order = ORDERS.includes(raw?.order) ? raw.order : 'parallel';
	const expiry = intIn(raw?.expiryDays, 1, LIMITS.maxExpiryDays);
	if (Number.isNaN(expiry))
		errors.push(`Expiry is 1 to ${LIMITS.maxExpiryDays} days, or empty for never.`);
	const remind = intIn(raw?.reminderDays, 0, LIMITS.maxReminderDays);
	if (Number.isNaN(remind))
		errors.push(`Reminders are every 1 to ${LIMITS.maxReminderDays} days, or 0 for none.`);

	const signers: SignerInput[] = [];
	const rawSigners = Array.isArray(raw?.signers) ? raw.signers : [];
	if (rawSigners.length > LIMITS.signersPerContract)
		errors.push(`At most ${LIMITS.signersPerContract} signers.`);
	for (const s of rawSigners.slice(0, LIMITS.signersPerContract)) {
		const name = line(s?.name, LIMITS.nameChars);
		const id = snowflake(s?.discordUserId);
		if (String(s?.discordUserId ?? '').trim() && !id)
			errors.push(`"${name || '?'}": a Discord id is 17 to 20 digits.`);
		if (!name) {
			errors.push('Every signer needs a name.');
			continue;
		}
		signers.push({
			name,
			roleLabel: line(s?.roleLabel, 60),
			discordUserId: id,
			requireLogin: !!id && !!s?.requireLogin,
		});
	}
	const ids = signers.map((s) => s.discordUserId).filter(Boolean);
	if (new Set(ids).size !== ids.length) errors.push('The same Discord account is listed twice.');

	const fields: FieldInput[] = [];
	const keys = new Set<string>();
	const rawFields = Array.isArray(raw?.fields) ? raw.fields : [];
	if (rawFields.length > LIMITS.fieldsPerContract)
		errors.push(`At most ${LIMITS.fieldsPerContract} fields.`);
	for (const f of rawFields.slice(0, LIMITS.fieldsPerContract)) {
		const label = line(f?.label, LIMITS.labelChars);
		if (!label) {
			errors.push('Every field needs a label.');
			continue;
		}
		const kind: FieldKind = FIELD_KINDS.includes(f?.kind) ? f.kind : 'text';
		let key = clean(f?.key, 32)
			.toLowerCase()
			.replace(/[^a-z0-9_]+/g, '_')
			.replace(/^_+|_+$/g, '');
		if (!key)
			key =
				label
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '_')
					.replace(/^_+|_+$/g, '')
					.slice(0, 32) || 'field';
		for (let n = 2; keys.has(key); n++) key = `${key.replace(/_\d+$/, '')}_${n}`.slice(0, 32);
		keys.add(key);
		const options =
			kind === 'dropdown'
				? [
						...new Set(
							(Array.isArray(f?.options) ? f.options : [])
								.map((o: unknown) => line(o, 60))
								.filter(Boolean)
						),
					].slice(0, LIMITS.dropdownOptions)
				: [];
		if (kind === 'dropdown' && options.length < 2)
			errors.push(`"${label}" needs at least two choices.`);
		const sp = Number.isInteger(Number(f?.signerPosition)) ? Number(f.signerPosition) : -1;
		if (sp < -1 || (signers.length > 0 && sp >= signers.length))
			errors.push(`"${label}" is for a signer that does not exist.`);
		fields.push({
			signerPosition: sp,
			key,
			label,
			kind,
			required: f?.required !== false,
			options: options as string[],
		});
	}

	if (errors.length) return { ok: false, errors };
	return {
		ok: true,
		value: {
			title,
			body,
			message: clean(raw?.message, LIMITS.messageChars),
			counterparty: line(raw?.counterparty, 120),
			governingLaw: line(raw?.governingLaw, 200),
			order,
			expiryDays: expiry as number | null,
			reminderDays: (remind as number | null) ?? 0,
			captureNetwork: raw?.captureNetwork !== false && raw?.captureNetwork !== 'false',
			notifyChannelId: snowflake(raw?.notifyChannelId),
			signers,
			fields,
		},
	};
}

/** What is still missing before a draft can be sent; empty means it can go. */
export function readyToSend(
	c: Pick<ContractInput, 'body' | 'signers' | 'title'> & {
		fields?: Pick<FieldInput, 'signerPosition' | 'label'>[];
	}
): string[] {
	const out: string[] = [];
	if (!c.title.trim()) out.push('Add a title.');
	if (!c.body.trim()) out.push('Write the text of the contract.');
	if (c.signers.length === 0) out.push('Add at least one signer.');
	for (const f of c.fields ?? [])
		if (f.signerPosition >= c.signers.length)
			out.push(`"${f.label}" is for a signer that does not exist.`);
	return out;
}

// ---------------------------------------------------------------------------
// Secret links
// ---------------------------------------------------------------------------

/** 32 random bytes as base64url: 43 characters, 256 bits. */
export function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** What is stored in place of a link: its SHA-256. */
export const hashToken = (token: string) => hashText(token);

// ---------------------------------------------------------------------------
// Who may sign now, and where the contract stands
// ---------------------------------------------------------------------------

export interface SignerState {
	id: number;
	position: number;
	status: SignerStatus;
}

/** The signers who may sign right now. */
export function mayNowSign(order: Order, signers: SignerState[]): number[] {
	const open = signers.filter((s) => s.status === 'pending' || s.status === 'viewed');
	if (order === 'parallel') return open.map((s) => s.id);
	if (signers.some((s) => s.status === 'declined')) return [];
	const first = [...open].sort((a, b) => a.position - b.position)[0];
	return first ? [first.id] : [];
}

export interface ContractState {
	status: ContractStatus;
	expiresAt: number | null;
}

/**
 * The status a contract should have given its signers. Only `sent` moves: a draft, a voided
 * contract and one already closed stay as they are. Declined beats expired beats completed.
 */
export function nextStatus(
	c: ContractState,
	signers: Pick<SignerState, 'status'>[],
	now: number
): ContractStatus {
	if (c.status !== 'sent') return c.status;
	if (signers.some((s) => s.status === 'declined')) return 'declined';
	if (signers.length > 0 && signers.every((s) => s.status === 'signed')) return 'completed';
	if (c.expiresAt !== null && c.expiresAt <= now) return 'expired';
	return 'sent';
}

export interface ReminderState extends SignerState {
	notifiedAt: number | null;
	lastRemindedAt: number | null;
	reminders: number;
	canNotify: boolean;
}

/** Signers to remind: able to sign now, notified, and quiet for `reminderDays`, up to the cap. */
export function remindersDue(
	order: Order,
	reminderDays: number,
	signers: ReminderState[],
	now: number
): number[] {
	if (reminderDays <= 0) return [];
	const may = new Set(mayNowSign(order, signers));
	return signers
		.filter(
			(s) =>
				may.has(s.id) &&
				s.canNotify &&
				s.notifiedAt !== null &&
				s.reminders < LIMITS.maxReminders
		)
		.filter((s) => (s.lastRemindedAt ?? s.notifiedAt!) + reminderDays * 86400 <= now)
		.map((s) => s.id);
}

// ---------------------------------------------------------------------------
// The text a signer sees
// ---------------------------------------------------------------------------

export const TOKENS = [
	'{signer.name}',
	'{signer.role}',
	'{server.name}',
	'{date}',
	'{contract.title}',
	'{counterparty.name}',
] as const;

export function renderBody(
	body: string,
	vars: {
		signerName: string;
		signerRole: string;
		serverName: string;
		date: string;
		title: string;
		counterparty: string;
	}
): string {
	return fillVariables(body, {
		'signer.name': vars.signerName,
		'signer.role': vars.signerRole,
		'server.name': vars.serverName,
		date: vars.date,
		'contract.title': vars.title,
		'counterparty.name': vars.counterparty,
	});
}

/** The fields one signer fills in: theirs, and the ones for everybody. */
export const fieldsFor = <T extends { signerPosition: number }>(
	fields: T[],
	position: number
): T[] => fields.filter((f) => f.signerPosition === -1 || f.signerPosition === position);

// ---------------------------------------------------------------------------
// A signature, checked
// ---------------------------------------------------------------------------

export interface Submission {
	signedName: string;
	consent: boolean;
	values: Record<string, string>;
}

export function checkSubmission(
	fields: Pick<FieldInput, 'key' | 'label' | 'kind' | 'required' | 'options'>[],
	raw: { signedName?: unknown; consent?: unknown; values?: Record<string, unknown> }
): Checked<Submission> {
	const errors: string[] = [];
	const signedName = line(raw.signedName, LIMITS.nameChars);
	if (signedName.length < 2) errors.push('Type your full name to sign.');
	if (!raw.consent) errors.push('Tick the box to agree to sign electronically.');
	const values: Record<string, string> = {};
	for (const f of fields) {
		const v = clean(raw.values?.[f.key], LIMITS.valueChars);
		if (f.kind === 'checkbox') {
			const on = v === 'on' || v === 'true' || v === '1';
			if (f.required && !on) errors.push(`Tick "${f.label}".`);
			values[f.key] = on ? 'yes' : 'no';
			continue;
		}
		if (!v) {
			if (f.required) errors.push(`Fill in "${f.label}".`);
			values[f.key] = '';
			continue;
		}
		if (f.kind === 'dropdown' && !f.options.includes(v)) {
			errors.push(`"${f.label}": pick one of the choices.`);
			continue;
		}
		if (f.kind === 'date') {
			const d = new Date(`${v}T00:00:00Z`);
			if (
				!/^\d{4}-\d{2}-\d{2}$/.test(v) ||
				Number.isNaN(d.getTime()) ||
				d.toISOString().slice(0, 10) !== v
			) {
				errors.push(`"${f.label}": use a date like 2026-12-31.`);
				continue;
			}
		}
		if (f.kind === 'initials' && !/^\p{L}{1,6}$/u.test(v)) {
			errors.push(`"${f.label}": 1 to 6 letters.`);
			continue;
		}
		values[f.key] = v;
	}
	if (errors.length) return { ok: false, errors };
	return { ok: true, value: { signedName, consent: true, values } };
}

/** A progress line for lists: "2 of 3 signed". */
export const progress = (signers: Pick<SignerState, 'status'>[]) =>
	`${signers.filter((s) => s.status === 'signed').length} of ${signers.length}`;
