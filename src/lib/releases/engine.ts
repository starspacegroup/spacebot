/**
 * Release Rooms: the rules that are not Discord and not the database. What a release may contain,
 * how a form is checked, when a signature expires, who falls under it. The entry decision itself
 * is the proved core in dafny/ReleaseGate.dfy (wrapped in src/lib/server/release-gate.ts).
 */

export const LIMITS = {
	releasesPerServer: 10,
	nameLength: 60,
	textLength: 20_000,
	clauses: 20,
	clauseLength: 400,
	roles: 25,
	rooms: 10,
	invites: 500,
	titleLength: 80,
	noticeLength: 300,
	typedNameLength: 100,
	fieldValueLength: 300,
	ageMax: 99,
	days: 3650,
	waitingMinutes: 1440,
	guestCap: 99,
	retentionDays: 3650,
	agentsPerServer: 5,
} as const;

export const SIGN_METHODS = ['click', 'typed_name', 'clauses'] as const;
export const SIGN_WHERE = ['discord', 'web', 'both'] as const;
export const EXPIRY_MODES = ['never', 'days', 'date', 'on_new_version'] as const;
export const RESIGN_MODES = ['version', 'period', 'session'] as const;
export const MUST_MODES = ['everyone', 'only_roles', 'except_roles'] as const;
export const MAY_MODES = ['everyone', 'only_roles', 'invited'] as const;
export const ADMISSION_MODES = ['manual', 'auto'] as const;
export const ROOM_KINDS = ['main', 'green', 'screening'] as const;
export const RECORD_MODES = ['off', 'per_session', 'always'] as const;
export const TRANSCRIBE_PROVIDERS = ['none', 'local', 'spacebot'] as const;
export const RECORD_OUTPUTS = ['video16x9', 'video9x16', 'audio'] as const;
export const NOTIFY_EVENTS = ['signed', 'revoked', 'waiting'] as const;
export const LANGUAGES = [
	'en',
	'es',
	'fr',
	'de',
	'pt',
	'it',
	'ja',
	'ko',
	'zh',
	'nl',
	'ru',
] as const;

/** The optional questions a release can ask. Each is stored only when the owner turns it on. */
export const FIELD_DEFS = {
	legal_name: { label: 'Legal name', style: 1, max: 100 },
	email: { label: 'Email address', style: 1, max: 120 },
	handle: { label: 'Name to credit (stage name or handle)', style: 1, max: 100 },
	note: { label: 'Anything we should know', style: 2, max: 300 },
	over18: { label: 'Are you 18 or older? (type yes or no)', style: 1, max: 3 },
} as const;
export type FieldKey = keyof typeof FIELD_DEFS;
export const FIELD_KEYS = Object.keys(FIELD_DEFS) as FieldKey[];
export type FieldSetting = { key: FieldKey; required: boolean };

export type Release = {
	id: number;
	guildId: string;
	name: string;
	enabled: boolean;
	signMethod: (typeof SIGN_METHODS)[number];
	signWhere: (typeof SIGN_WHERE)[number];
	fields: FieldSetting[];
	minAge: number | null;
	expiryMode: (typeof EXPIRY_MODES)[number];
	expiryDays: number | null;
	expiryDate: string | null;
	resignMode: (typeof RESIGN_MODES)[number];
	resignPeriodDays: number | null;
	allowRevoke: boolean;
	mustMode: (typeof MUST_MODES)[number];
	mustRoleIds: string[];
	mayMode: (typeof MAY_MODES)[number];
	mayRoleIds: string[];
	hideUntilSigned: boolean;
	admissionMode: (typeof ADMISSION_MODES)[number];
	waitingTimeoutMinutes: number | null;
	guestCap: number | null;
	sessionRequired: boolean;
	signedRoleId: string | null;
	approvedRoleId: string | null;
	admittedRoleId: string | null;
	coversRecording: boolean;
	recordingNotice: string;
	recordMode: (typeof RECORD_MODES)[number];
	recordAgentId: number | null;
	recordOutputs: string[];
	transcribeProvider: (typeof TRANSCRIBE_PROVIDERS)[number];
	language: string;
	template: string;
	recordRetentionDays: number | null;
	panelChannelId: string | null;
	panelMessageId: string | null;
	/** The other party to the release (the owner's legal name), printed on every signed record. */
	counterparty: string;
	governingLaw: string;
	/** Keep the signer's IP address and browser with the signature. */
	captureNetwork: boolean;
};

/** What the editor saves. Anything the owner can change lives here; ids and role ids the bot makes do not. */
export type ReleaseInput = Pick<
	Release,
	| 'name'
	| 'enabled'
	| 'signMethod'
	| 'signWhere'
	| 'fields'
	| 'minAge'
	| 'expiryMode'
	| 'expiryDays'
	| 'expiryDate'
	| 'resignMode'
	| 'resignPeriodDays'
	| 'allowRevoke'
	| 'mustMode'
	| 'mustRoleIds'
	| 'mayMode'
	| 'mayRoleIds'
	| 'hideUntilSigned'
	| 'admissionMode'
	| 'waitingTimeoutMinutes'
	| 'guestCap'
	| 'sessionRequired'
	| 'coversRecording'
	| 'recordingNotice'
	| 'recordMode'
	| 'recordAgentId'
	| 'recordOutputs'
	| 'transcribeProvider'
	| 'language'
	| 'template'
	| 'recordRetentionDays'
	| 'counterparty'
	| 'governingLaw'
	| 'captureNetwork'
>;

export const DEFAULT_RELEASE: ReleaseInput = {
	name: '',
	enabled: true,
	signMethod: 'click',
	signWhere: 'discord',
	fields: [],
	minAge: null,
	expiryMode: 'never',
	expiryDays: null,
	expiryDate: null,
	resignMode: 'version',
	resignPeriodDays: null,
	allowRevoke: true,
	mustMode: 'everyone',
	mustRoleIds: [],
	mayMode: 'everyone',
	mayRoleIds: [],
	hideUntilSigned: false,
	admissionMode: 'manual',
	waitingTimeoutMinutes: null,
	guestCap: null,
	sessionRequired: false,
	coversRecording: false,
	recordingNotice: 'This room is being recorded.',
	recordMode: 'off',
	recordAgentId: null,
	recordOutputs: ['video16x9', 'audio'],
	transcribeProvider: 'local',
	language: 'en',
	template: 'default',
	recordRetentionDays: null,
	counterparty: '',
	governingLaw: '',
	captureNetwork: true,
};

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const oneOf = <T extends readonly string[]>(list: T, v: unknown, fallback: T[number]): T[number] =>
	list.includes(String(v)) ? (String(v) as T[number]) : fallback;
const inRange = (v: unknown, min: number, max: number): number | null => {
	if (v === null || v === undefined || v === '') return null;
	const n = Number(v);
	return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : null;
};
const snowflakes = (v: unknown, max: number): string[] => {
	const list = Array.isArray(v) ? v : [];
	return [...new Set(list.map(String).filter((x) => /^\d{17,20}$/.test(x)))].slice(0, max);
};

/** Check what the editor sent, clamp what can be clamped, and say what cannot be fixed. */
export function checkRelease(raw: Record<string, any>): Checked<ReleaseInput> {
	const errors: string[] = [];
	const name = String(raw.name ?? '')
		.trim()
		.slice(0, LIMITS.nameLength);
	if (!name) errors.push('Give the release a name.');

	const fields: FieldSetting[] = [];
	for (const f of Array.isArray(raw.fields) ? raw.fields : []) {
		const key = String(f?.key ?? '') as FieldKey;
		if (FIELD_KEYS.includes(key) && !fields.some((x) => x.key === key))
			fields.push({ key, required: f.required !== false });
	}

	const signMethod = oneOf(SIGN_METHODS, raw.signMethod, 'click');
	let signWhere = oneOf(SIGN_WHERE, raw.signWhere, 'discord');
	// Ticking clauses needs room to read them; Discord's form cannot hold a checkbox per clause.
	if (signMethod === 'clauses' && signWhere === 'discord') signWhere = 'both';

	const expiryMode = oneOf(EXPIRY_MODES, raw.expiryMode, 'never');
	const expiryDays = inRange(raw.expiryDays, 1, LIMITS.days);
	const expiryDate = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.expiryDate ?? ''))
		? String(raw.expiryDate)
		: null;
	if (expiryMode === 'days' && !expiryDays) errors.push('Say how many days a signature lasts.');
	if (expiryMode === 'date' && !expiryDate) errors.push('Pick the date signatures expire.');

	const resignMode = oneOf(RESIGN_MODES, raw.resignMode, 'version');
	const resignPeriodDays = inRange(raw.resignPeriodDays, 1, LIMITS.days);
	if (resignMode === 'period' && !resignPeriodDays)
		errors.push('Say how many days before people sign again.');

	const mustMode = oneOf(MUST_MODES, raw.mustMode, 'everyone');
	const mustRoleIds = snowflakes(raw.mustRoleIds, LIMITS.roles);
	if (mustMode !== 'everyone' && mustRoleIds.length === 0)
		errors.push('Pick at least one role for "who must sign".');
	const mayMode = oneOf(MAY_MODES, raw.mayMode, 'everyone');
	const mayRoleIds = snowflakes(raw.mayRoleIds, LIMITS.roles);
	if (mayMode === 'only_roles' && mayRoleIds.length === 0)
		errors.push('Pick at least one role for "who may sign".');

	const minAge = inRange(raw.minAge, 1, LIMITS.ageMax);
	if (minAge && !fields.some((f) => f.key === 'over18'))
		errors.push('A minimum age needs the "18 or older" question turned on.');

	const recordMode = oneOf(RECORD_MODES, raw.recordMode, 'off');
	const coversRecording = raw.coversRecording === true || raw.coversRecording === 'on';
	if (recordMode !== 'off' && !coversRecording)
		errors.push(
			'Recording needs the release to say it covers recording, so guests agree to it.'
		);

	if (errors.length) return { ok: false, errors };

	return {
		ok: true,
		value: {
			name,
			enabled: raw.enabled !== false && raw.enabled !== 'off',
			signMethod,
			signWhere,
			fields,
			minAge,
			expiryMode,
			expiryDays,
			expiryDate,
			resignMode,
			resignPeriodDays,
			allowRevoke: raw.allowRevoke !== false && raw.allowRevoke !== 'off',
			mustMode,
			mustRoleIds,
			mayMode,
			mayRoleIds,
			hideUntilSigned: raw.hideUntilSigned === true || raw.hideUntilSigned === 'on',
			admissionMode: oneOf(ADMISSION_MODES, raw.admissionMode, 'manual'),
			waitingTimeoutMinutes: inRange(raw.waitingTimeoutMinutes, 1, LIMITS.waitingMinutes),
			guestCap: inRange(raw.guestCap, 1, LIMITS.guestCap),
			sessionRequired: raw.sessionRequired === true || raw.sessionRequired === 'on',
			coversRecording,
			recordingNotice: String(raw.recordingNotice ?? '')
				.trim()
				.slice(0, LIMITS.noticeLength),
			recordMode,
			recordAgentId: inRange(raw.recordAgentId, 1, Number.MAX_SAFE_INTEGER),
			recordOutputs: (Array.isArray(raw.recordOutputs) ? raw.recordOutputs : [])
				.map(String)
				.filter((o: string) => (RECORD_OUTPUTS as readonly string[]).includes(o)),
			transcribeProvider: oneOf(TRANSCRIBE_PROVIDERS, raw.transcribeProvider, 'local'),
			language: oneOf(LANGUAGES, raw.language, 'en'),
			template:
				String(raw.template ?? 'default')
					.replace(/[^a-z0-9_-]/gi, '')
					.slice(0, 40) || 'default',
			recordRetentionDays: inRange(raw.recordRetentionDays, 1, LIMITS.retentionDays),
			counterparty: String(raw.counterparty ?? '')
				.trim()
				.slice(0, 200),
			governingLaw: String(raw.governingLaw ?? '')
				.trim()
				.slice(0, 200),
			captureNetwork: raw.captureNetwork !== false,
		},
	};
}

export type VersionInput = { text: string; clauses: string[] };

export function checkVersionText(raw: Record<string, any>): Checked<VersionInput> {
	const text = String(raw.text ?? '')
		.replace(/\r\n/g, '\n')
		.trim();
	const errors: string[] = [];
	if (text.length < 20) errors.push('The release text is too short to mean anything.');
	if (text.length > LIMITS.textLength)
		errors.push(`The release text is over ${LIMITS.textLength} characters.`);
	const clauses = (
		Array.isArray(raw.clauses) ? raw.clauses : String(raw.clauses ?? '').split('\n')
	)
		.map((c: unknown) => String(c).trim())
		.filter(Boolean)
		.map((c: string) => c.slice(0, LIMITS.clauseLength))
		.slice(0, LIMITS.clauses);
	return errors.length ? { ok: false, errors } : { ok: true, value: { text, clauses } };
}

/** SHA-256 of the exact text signed, as hex. */
export async function hashText(text: string): Promise<string> {
	const bytes = new TextEncoder().encode(text);
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What a hash covers: the text and its clauses, so changing a clause changes the hash. */
export const signedContent = (text: string, clauses: string[]) =>
	clauses.length ? `${text}\n\n---\n${clauses.map((c, i) => `${i + 1}. ${c}`).join('\n')}` : text;

/** Fill the variables a release text can use. Unknown ones are left as written. */
export function fillVariables(text: string, vars: Record<string, string | undefined>): string {
	return text.replace(/\{([a-z]+\.[a-z]+|date)\}/gi, (whole, key: string) => vars[key] ?? whole);
}

/** Unix seconds when a signature made at `now` stops counting; 0 = it does not expire by date. */
export function expiryFor(
	release: Pick<Release, 'expiryMode' | 'expiryDays' | 'expiryDate'>,
	now: number
): number {
	if (release.expiryMode === 'days' && release.expiryDays)
		return now + release.expiryDays * 86400;
	if (release.expiryMode === 'date' && release.expiryDate) {
		const t = Date.parse(`${release.expiryDate}T23:59:59Z`) / 1000;
		return Number.isFinite(t) ? Math.floor(t) : 0;
	}
	return 0;
}

/** Does the "who must sign" rule cover this member? Hosts are handled before this. */
export function mustSign(
	release: Pick<Release, 'mustMode' | 'mustRoleIds'>,
	memberRoleIds: string[]
): boolean {
	if (release.mustMode === 'everyone') return true;
	const has = release.mustRoleIds.some((r) => memberRoleIds.includes(r));
	return release.mustMode === 'only_roles' ? has : !has;
}

export type MaySign = { ok: true } | { ok: false; reason: 'role' | 'invite' | 'age' };

/** May this member sign at all? `invited` is whether a host invited them by name. */
export function maySign(
	release: Pick<Release, 'mayMode' | 'mayRoleIds'>,
	memberRoleIds: string[],
	invited: boolean
): MaySign {
	if (
		release.mayMode === 'only_roles' &&
		!release.mayRoleIds.some((r) => memberRoleIds.includes(r))
	)
		return { ok: false, reason: 'role' };
	if (release.mayMode === 'invited' && !invited) return { ok: false, reason: 'invite' };
	return { ok: true };
}

/** Check a signer's answers against what the release asks. */
export function checkAnswers(
	release: Pick<Release, 'signMethod' | 'fields' | 'minAge'>,
	clauseCount: number,
	raw: { name?: unknown; fields?: Record<string, unknown>; ticks?: unknown }
): Checked<{ signedName: string | null; fieldValues: Record<string, string> }> {
	const errors: string[] = [];
	let signedName: string | null = null;
	if (release.signMethod === 'typed_name') {
		signedName = String(raw.name ?? '')
			.trim()
			.slice(0, LIMITS.typedNameLength);
		if (signedName.length < 2) errors.push('Type your full name to sign.');
	}
	if (release.signMethod === 'clauses') {
		const ticks = Array.isArray(raw.ticks) ? raw.ticks.map(Number) : [];
		for (let i = 0; i < clauseCount; i++)
			if (!ticks.includes(i)) {
				errors.push('Tick every clause to sign.');
				break;
			}
		signedName =
			String(raw.name ?? '')
				.trim()
				.slice(0, LIMITS.typedNameLength) || null;
	}
	const fieldValues: Record<string, string> = {};
	for (const f of release.fields) {
		const value = String(raw.fields?.[f.key] ?? '')
			.trim()
			.slice(0, LIMITS.fieldValueLength);
		if (f.required && !value) errors.push(`${FIELD_DEFS[f.key].label} is required.`);
		if (value) fieldValues[f.key] = value;
	}
	if (release.minAge && !release.fields.some((f) => f.key === 'over18'))
		errors.push('A minimum age needs the "18 or older" question turned on.');
	if (release.minAge && fieldValues.over18 !== undefined && !/^y(es)?$/i.test(fieldValues.over18))
		errors.push(`You must be at least ${release.minAge} to sign.`);
	return errors.length ? { ok: false, errors } : { ok: true, value: { signedName, fieldValues } };
}

/** Discord messages hold 2000 characters (4096 in an embed description). Cut at a paragraph. */
export function excerpt(text: string, max = 1800): { shown: string; cut: boolean } {
	if (text.length <= max) return { shown: text, cut: false };
	const slice = text.slice(0, max);
	const at = Math.max(
		slice.lastIndexOf('\n\n'),
		slice.lastIndexOf('\n'),
		slice.lastIndexOf('. ')
	);
	return { shown: (at > max * 0.5 ? slice.slice(0, at) : slice).trimEnd() + ' …', cut: true };
}
