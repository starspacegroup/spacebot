/** Turns a stored signature into the plain-text signed record (see src/lib/releases/record.ts). */
import type { Release } from '../releases/engine.js';
import { fillVariables } from '../releases/engine.js';
import { buildSignedRecord } from '../releases/record.js';
import { getVersion, type Signature } from '../db/releases.js';

export async function signedRecordText(
	db: any,
	sig: Signature,
	release: Pick<Release, 'name' | 'counterparty' | 'governingLaw'>,
	serverName: string
): Promise<string> {
	const version = await getVersion(db, sig.versionId);
	// Rows signed before the text was kept fall back to the stored version, with the same variables.
	const rendered =
		sig.renderedText ??
		fillVariables(version?.text ?? '', {
			'server.name': serverName,
			'user.name': sig.displayName ?? sig.signedName ?? '',
			date: new Date(sig.signedAt * 1000).toISOString().slice(0, 10),
			'release.name': release.name,
		});
	return buildSignedRecord({
		serverName,
		releaseName: release.name,
		// What was in force at signing, not what the owner has typed since.
		counterparty: sig.counterparty,
		governingLaw: sig.governingLaw,
		version: sig.version,
		renderedText: rendered,
		clauses: version?.clauses ?? [],
		userId: sig.userId,
		username: sig.username,
		displayName: sig.displayName,
		signedName: sig.signedName,
		fieldValues: sig.fieldValues,
		method: sig.method,
		source: sig.source,
		econsent: sig.econsent,
		signedAt: sig.signedAt,
		expiresAt: sig.expiresAt,
		ip: sig.ip,
		userAgent: sig.userAgent,
		textHash: sig.textHash,
		renderedHash: sig.renderedHash,
		status: sig.status,
		revokedAt: sig.revokedAt,
		revokeReason: sig.revokeReason,
		consentWithdrawnAt: sig.consentWithdrawnAt,
	});
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
