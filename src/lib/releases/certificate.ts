/**
 * The signed record as a PDF certificate, and what a verification page says about a hash.
 *
 * Pure. The same signed record always gives the same blocks, so a certificate can be rebuilt
 * later and compared. It repeats only what was stored at signing, plus an integrity line saying
 * whether the stored text still matches the hash taken when it was signed.
 */

import { buildPdf, type PdfBlock } from '../pdf.js';
import { ECONSENT_CHECKBOX, ECONSENT_NOTICE, type SignedRecordInput } from './record.js';

export type Integrity = 'match' | 'mismatch' | 'unknown';

const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

export function integrityLine(i: Integrity): string {
	if (i === 'match') return 'The stored text still matches the hash taken when it was signed.';
	if (i === 'mismatch')
		return 'WARNING: the stored text does NOT match the hash taken when it was signed.';
	return 'Not checked: this signature was made before the signed text was kept.';
}

export function verifyUrl(origin: string, hash: string): string {
	return `${origin.replace(/\/$/, '')}/verify/${hash}`;
}

/** The certificate's content, ready for `buildPdf`. */
export function recordPdfBlocks(
	r: SignedRecordInput,
	integrity: Integrity,
	origin = ''
): PdfBlock[] {
	const b: PdfBlock[] = [];
	const kv = (k: string, v: string | null | undefined) => {
		if (v) b.push({ t: 'kv', k, v });
	};

	b.push({ t: 'title', text: 'Certificate of signing' });
	b.push({ t: 'p', text: `${r.releaseName}, ${r.serverName}` });
	b.push({ t: 'rule' });

	b.push({ t: 'h', text: 'The document' });
	kv('Document', r.releaseName);
	kv('Server', r.serverName);
	kv('Between', r.counterparty ? `${r.counterparty} and the signer below` : null);
	kv('Governing law', r.governingLaw);
	kv('Version', String(r.version));

	b.push({ t: 'h', text: 'The signer' });
	kv('Discord account id', r.userId);
	kv('Discord username', r.username);
	kv('Display name', r.displayName);
	kv('Name typed', r.signedName);
	for (const [k, v] of Object.entries(r.fieldValues)) kv(`Answer: ${k}`, v);

	b.push({ t: 'h', text: 'The signing' });
	kv('Signed at (UTC)', iso(r.signedAt));
	kv('Expires (UTC)', r.expiresAt ? iso(r.expiresAt) : null);
	kv('Method', r.method);
	kv('Where', r.source === 'web' ? 'Web page, after Discord login' : 'Discord');
	kv(
		'Electronic consent',
		r.econsent === 'checkbox'
			? `Given by ticking a box that read: ${ECONSENT_CHECKBOX}`
			: r.econsent === 'notice'
				? `Notice shown with the sign button: ${ECONSENT_NOTICE}`
				: 'Not recorded (signed before this was kept)'
	);
	if (r.ticks?.length) kv('Clauses ticked', r.ticks.join(', '));
	kv('IP address', r.ip);
	kv('Browser', r.userAgent);

	b.push({ t: 'h', text: 'Integrity' });
	b.push({ t: 'p', text: integrityLine(integrity) });
	if (r.renderedHash)
		b.push({ t: 'kv', k: 'SHA-256 of text shown', v: r.renderedHash, mono: true });
	if (r.textHash) b.push({ t: 'kv', k: 'SHA-256 of version', v: r.textHash, mono: true });
	if (r.renderedHash && origin)
		b.push({ t: 'kv', k: 'Verify', v: verifyUrl(origin, r.renderedHash), mono: true });

	b.push({ t: 'h', text: 'Status' });
	kv('Status', r.status);
	if (r.revokedAt) kv('Withdrawn at (UTC)', iso(r.revokedAt));
	kv('Reason', r.revokeReason);
	if (r.consentWithdrawnAt)
		kv('Consent to electronic records withdrawn (UTC)', iso(r.consentWithdrawnAt));

	b.push({ t: 'h', text: 'Text as shown to the signer' });
	b.push({ t: 'mono', text: r.renderedText.trim() });
	if (r.clauses.length) {
		b.push({ t: 'h', text: 'Clauses' });
		r.clauses.forEach((c, i) => b.push({ t: 'p', text: `${i + 1}. ${c}` }));
	}

	b.push({ t: 'rule' });
	b.push({
		t: 'p',
		text: 'This certificate is a record of what was stored when the document was signed. It is not legal advice, and it does not by itself make an agreement binding.',
	});
	return b;
}

export function recordPdf(
	r: SignedRecordInput,
	integrity: Integrity,
	origin = '',
	created = new Date(r.signedAt * 1000)
): Uint8Array {
	return buildPdf(recordPdfBlocks(r, integrity, origin), {
		title: `Certificate of signing: ${r.releaseName}`,
		subject: `Signed by ${r.displayName ?? r.username ?? r.userId}`,
		footer: `${r.releaseName} v${r.version} · ${r.userId}`,
		created,
	});
}

/** A file name for a record: letters, digits and dashes only. */
export function recordFileName(
	r: Pick<SignedRecordInput, 'releaseName' | 'userId' | 'version'>,
	ext: string
): string {
	const slug =
		r.releaseName
			.normalize('NFD')
			.replace(/[^a-zA-Z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'release';
	return `${slug}-${r.userId}-v${r.version}.${ext}`;
}
