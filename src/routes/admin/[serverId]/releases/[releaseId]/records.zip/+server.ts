/**
 * Every signed record of one release in one ZIP: a PDF certificate for each signature, a plain
 * text copy, the CSV, and a manifest of hashes. Full administrators only.
 *
 *   ?status=active|revoked|expired   only signatures with that status (all by default)
 *   ?offset=N                        skip the newest N, for a release with more than the cap
 */
import { error } from '@sveltejs/kit';
import { audit, getRelease, listSignatures, nowSeconds } from '$lib/db/releases.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { recordFileName } from '$lib/releases/certificate.js';
import { buildSignedRecord } from '$lib/releases/record.js';
import { requireFullAdmin } from '$lib/server/release-admin.js';
import { signedRecordInput } from '$lib/server/release-record.js';
import { recordPdf } from '$lib/releases/certificate.js';
import { buildZip, type ZipFile } from '$lib/zip.js';

/** Signatures per archive: a Worker has limited memory and time. */
export const CAP = 100;
const STATUSES = new Set(['active', 'revoked', 'expired']);

export async function GET(event: any) {
	const denied = await requireFullAdmin(event);
	if (denied) throw error(denied.status, denied.message);
	const db = event.platform?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const release = await getRelease(db, event.params.serverId, Number(event.params.releaseId));
	if (!release) throw error(404, 'Not found');

	const status = event.url.searchParams.get('status') ?? '';
	if (status && !STATUSES.has(status)) throw error(400, 'Unknown status');
	const offset = Math.max(0, Math.floor(Number(event.url.searchParams.get('offset')) || 0));
	const rows = await listSignatures(db, release.id, {
		status: status || undefined,
		limit: CAP,
		offset,
	});

	let serverName = 'this server';
	const token = getEnv('DISCORD_BOT_TOKEN', event.platform);
	if (token)
		try {
			serverName =
				((await createDiscordRestClient(token).guilds.fetch(event.params.serverId)) as any)
					?.name ?? serverName;
		} catch {
			// The name is only a label on the copies.
		}

	const files: ZipFile[] = [];
	const manifest: string[] = ['file,user_id,version,status,signed_at,integrity,rendered_hash'];
	for (const sig of rows) {
		const { input, integrity } = await signedRecordInput(db, sig, release, serverName);
		const base = recordFileName(input, 'pdf').replace(/\.pdf$/, '');
		files.push({
			name: `records/${base}.pdf`,
			data: recordPdf(input, integrity, event.url.origin),
			modified: new Date(sig.signedAt * 1000),
		});
		files.push({
			name: `records/${base}.txt`,
			data: buildSignedRecord(input),
			modified: new Date(sig.signedAt * 1000),
		});
		manifest.push(
			[
				`records/${base}.pdf`,
				sig.userId,
				sig.version,
				sig.status,
				new Date(sig.signedAt * 1000).toISOString(),
				integrity,
				sig.renderedHash ?? '',
			].join(',')
		);
	}
	files.push({ name: 'manifest.csv', data: manifest.join('\n') + '\n' });
	files.push({
		name: 'README.txt',
		data:
			`${release.name} (${serverName})\n` +
			`${rows.length} signed records${status ? `, status ${status}` : ''}, newest first, starting at ${offset}.\n` +
			(rows.length === CAP
				? `There may be more: add ?offset=${offset + CAP} to the address for the next ${CAP}.\n`
				: '') +
			'Each signature has a PDF certificate and a plain text copy. manifest.csv lists the hashes;\n' +
			'a hash can be checked on the verify page of the SpaceBot site.\n' +
			'signatures.csv from the release page has every column of the stored record.\n',
	});

	await audit(db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId: null,
		actorId: event.cookies.get('discord_user_id') ?? null,
		action: 'record_exported',
		detail: `zip of ${rows.length}${status ? ` (${status})` : ''} from ${offset}`,
		now: nowSeconds(),
	});
	return new Response(buildZip(files) as unknown as BodyInit, {
		headers: {
			'Content-Type': 'application/zip',
			'Content-Disposition': `attachment; filename="release-${release.id}-records${offset ? `-from-${offset}` : ''}.zip"`,
			'Cache-Control': 'no-store',
		},
	});
}
