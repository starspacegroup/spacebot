/**
 * The signed record of a release: the plain-text copy a signer keeps and an owner exports, the
 * wording of the electronic-signature consent, and the line diff shown between two versions.
 *
 * Pure: no database, no network. The record repeats only what was stored at signing, so the same
 * signature always prints the same text.
 */

export const ECONSENT_CHECKBOX =
	'I agree to sign this document electronically. I understand that my electronic signature has the same effect as a handwritten one, that I may ask for a paper or other copy, and that I may withdraw this consent at any time without cancelling what I have already signed.';

export const ECONSENT_NOTICE =
	'By pressing the sign button you agree to sign electronically. Your electronic signature has the same effect as a handwritten one. You may ask for a copy or withdraw this consent at any time with /release status.';

export type SignedRecordInput = {
	serverName: string;
	releaseName: string;
	counterparty: string;
	governingLaw: string;
	version: number;
	/** The text the signer was shown, variables filled in. */
	renderedText: string;
	clauses: string[];
	/** Clause numbers (1-based) the signer ticked, when the release asked for ticks. */
	ticks?: number[];
	userId: string;
	username: string | null;
	displayName: string | null;
	signedName: string | null;
	fieldValues: Record<string, string>;
	method: string;
	source: string;
	econsent: string;
	signedAt: number;
	expiresAt: number;
	ip: string | null;
	userAgent: string | null;
	textHash: string;
	renderedHash: string | null;
	status: string;
	revokedAt: number | null;
	revokeReason: string | null;
	consentWithdrawnAt: number | null;
};

const iso = (s: number) => new Date(s * 1000).toISOString();

/** Strip control characters and cap the length of anything a client sent, before it is stored. */
export function cleanEvidence(value: unknown, max: number): string | null {
	const s = String(value ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.trim()
		.slice(0, max);
	return s ? s : null;
}

/** An IP address as the client network reported it, or null when it does not look like one. */
export function cleanIp(value: unknown): string | null {
	const s = String(value ?? '').trim();
	if (!s || s.length > 45) return null;
	return /^[0-9a-fA-F:.]+$/.test(s) && (s.includes('.') || s.includes(':')) ? s : null;
}

/** The record as plain text. Lines are fixed so a copy can be compared with the original. */
export function buildSignedRecord(r: SignedRecordInput): string {
	const lines: string[] = [];
	const push = (label: string, value: string | null | undefined) => {
		if (value) lines.push(`${label}: ${value}`);
	};
	lines.push('SIGNED RECORD', '=============', '');
	push('Document', r.releaseName);
	push('Server', r.serverName);
	push('Between', r.counterparty ? `${r.counterparty} and the signer below` : null);
	push('Governing law', r.governingLaw);
	push('Version', String(r.version));
	push('Text hash (SHA-256)', r.textHash);
	push('Shown to signer hash (SHA-256)', r.renderedHash);
	lines.push('', 'SIGNER', '------');
	push('Discord account id', r.userId);
	push('Discord username', r.username);
	push('Display name', r.displayName);
	push('Name typed', r.signedName);
	for (const [k, v] of Object.entries(r.fieldValues)) push(`Answer (${k})`, v);
	lines.push('', 'SIGNING', '-------');
	push('Signed at (UTC)', iso(r.signedAt));
	push('Expires (UTC)', r.expiresAt ? iso(r.expiresAt) : null);
	push('Method', r.method);
	push('Where', r.source === 'web' ? 'web page, after Discord login' : 'Discord');
	push(
		'Electronic signature consent',
		r.econsent === 'checkbox'
			? 'given by ticking a box that read: ' + ECONSENT_CHECKBOX
			: r.econsent === 'notice'
				? 'notice shown with the sign button: ' + ECONSENT_NOTICE
				: 'not recorded (signed before this was kept)'
	);
	if (r.ticks?.length) push('Clauses ticked', r.ticks.join(', '));
	push('IP address', r.ip);
	push('Browser', r.userAgent);
	lines.push('', 'STATUS', '------');
	push('Status', r.status);
	if (r.revokedAt) push('Withdrawn at (UTC)', iso(r.revokedAt));
	push('Reason', r.revokeReason);
	if (r.consentWithdrawnAt)
		push('Consent to electronic records withdrawn at (UTC)', iso(r.consentWithdrawnAt));
	lines.push('', 'TEXT AS SHOWN', '-------------', '', r.renderedText.trim());
	if (r.clauses.length) {
		lines.push('', 'CLAUSES', '-------');
		r.clauses.forEach((c, i) => lines.push(`${i + 1}. ${c}`));
	}
	lines.push('');
	return lines.join('\n');
}

export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

/** A line diff by longest common subsequence. Inputs are capped so a huge text cannot stall a page. */
export function diffLines(before: string, after: string, maxLines = 600): DiffLine[] {
	const a = before.split('\n').slice(0, maxLines);
	const b = after.split('\n').slice(0, maxLines);
	const n = a.length;
	const m = b.length;
	const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			table[i][j] =
				a[i] === b[j]
					? table[i + 1][j + 1] + 1
					: Math.max(table[i + 1][j], table[i][j + 1]);
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ kind: 'same', text: a[i] });
			i++;
			j++;
		} else if (table[i + 1][j] >= table[i][j + 1]) out.push({ kind: 'del', text: a[i++] });
		else out.push({ kind: 'add', text: b[j++] });
	}
	while (i < n) out.push({ kind: 'del', text: a[i++] });
	while (j < m) out.push({ kind: 'add', text: b[j++] });
	return out;
}
