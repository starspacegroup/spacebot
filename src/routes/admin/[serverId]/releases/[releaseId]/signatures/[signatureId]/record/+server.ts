/** One signature as a plain-text signed record, for the owner's files. Full administrators only. */
import { error } from '@sveltejs/kit';
import { audit, getRelease, getSignature, nowSeconds } from '$lib/db/releases.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { requireFullAdmin } from '$lib/server/release-admin.js';
import { signedRecordPdf, signedRecordText } from '$lib/server/release-record.js';
import { recordFileName } from '$lib/releases/certificate.js';

export async function GET(event: any) {
	const denied = await requireFullAdmin(event);
	if (denied) throw error(denied.status, denied.message);
	const db = event.platform?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const release = await getRelease(db, event.params.serverId, Number(event.params.releaseId));
	const sig = release
		? await getSignature(db, event.params.serverId, Number(event.params.signatureId))
		: null;
	if (!release || !sig || sig.releaseId !== release.id) throw error(404, 'Not found');
	let serverName = 'this server';
	const token = getEnv('DISCORD_BOT_TOKEN', event.platform);
	if (token)
		try {
			serverName =
				((await createDiscordRestClient(token).guilds.fetch(event.params.serverId)) as any)
					?.name ?? serverName;
		} catch {
			// The name is only a label on the copy.
		}
	const pdf = event.url.searchParams.get('format') === 'pdf';
	const made = pdf ? await signedRecordPdf(db, sig, release, serverName, event.url.origin) : null;
	const text = made ? '' : await signedRecordText(db, sig, release, serverName);
	await audit(db, {
		guildId: release.guildId,
		releaseId: release.id,
		userId: sig.userId,
		actorId: event.cookies.get('discord_user_id') ?? null,
		action: 'record_exported',
		detail: `signature ${sig.id}${pdf ? ' (pdf)' : ''}`,
		now: nowSeconds(),
	});
	if (made)
		return new Response(made.bytes as unknown as BodyInit, {
			headers: {
				'Content-Type': 'application/pdf',
				'Content-Disposition': `attachment; filename="${recordFileName(made.input, 'pdf')}"`,
				'Cache-Control': 'no-store',
			},
		});
	return new Response(text, {
		headers: {
			'Content-Type': 'text/plain; charset=utf-8',
			'Content-Disposition': `attachment; filename="signed-${release.id}-${sig.userId}-v${sig.version}.txt"`,
			'Cache-Control': 'no-store',
		},
	});
}
