/** The signatures of one release as a CSV, for the owner's own records. Full administrators only. */
import { error } from '@sveltejs/kit';
import { getRelease, listSignatures } from '$lib/db/releases.js';
import { requireFullAdmin, csvCell } from '$lib/server/release-admin.js';
import { memberNames } from '$lib/server/token-admin.js';

export async function GET(event) {
	const denied = await requireFullAdmin(event);
	if (denied) throw error(denied.status, denied.message);
	const db = (event.platform as any)?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const release = await getRelease(db, event.params.serverId, Number(event.params.releaseId));
	if (!release) throw error(404, 'Not found');
	const rows = await listSignatures(db, release.id, { limit: 5000 });
	const names = await memberNames(
		db,
		event.params.serverId,
		rows.map((r) => r.userId)
	);
	const fieldKeys = [...new Set(rows.flatMap((r) => Object.keys(r.fieldValues)))];
	const head = [
		'user_id',
		'name',
		'signed_name',
		'status',
		'version',
		'text_hash',
		'signed_at',
		'expires_at',
		'method',
		'source',
		'revoked_at',
		'revoke_reason',
		'discord_username',
		'display_name',
		'econsent',
		'ip',
		'user_agent',
		'counterparty',
		'governing_law',
		'rendered_hash',
		'consent_withdrawn_at',
		...fieldKeys,
	];
	const iso = (n: number | null) => (n ? new Date(n * 1000).toISOString() : '');
	const lines = rows.map((r) =>
		[
			r.userId,
			names.get(r.userId) ?? '',
			r.signedName ?? '',
			r.status,
			r.version,
			r.textHash,
			iso(r.signedAt),
			iso(r.expiresAt),
			r.method,
			r.source,
			iso(r.revokedAt),
			r.revokeReason ?? '',
			r.username ?? '',
			r.displayName ?? '',
			r.econsent,
			r.ip ?? '',
			r.userAgent ?? '',
			r.counterparty,
			r.governingLaw,
			r.renderedHash ?? '',
			iso(r.consentWithdrawnAt),
			...fieldKeys.map((k) => r.fieldValues[k] ?? ''),
		]
			.map(csvCell)
			.join(',')
	);
	return new Response([head.map(csvCell).join(','), ...lines].join('\n'), {
		headers: {
			'Content-Type': 'text/csv; charset=utf-8',
			'Content-Disposition': `attachment; filename="release-${release.id}-signatures.csv"`,
			'Cache-Control': 'no-store',
		},
	});
}
