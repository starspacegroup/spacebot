/**
 * A signer's own copy of what they signed. Only the signed-in member sees their own record.
 * GET shows it; GET ?format=pdf downloads a PDF certificate; GET ?format=txt downloads text; POST withdraws consent
 * to electronic records, which is noted and told to the hosts and does not undo the signature.
 */
import { error, redirect } from '@sveltejs/kit';
import {
	audit,
	getRelease,
	getSettings,
	latestSignatureOf,
	nowSeconds,
	withdrawConsent,
} from '$lib/db/releases.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { escapeHtml, signedRecordPdf, signedRecordText } from '$lib/server/release-record.js';
import { recordFileName } from '$lib/releases/certificate.js';

async function load(event: any) {
	const { params, cookies, platform, url } = event;
	const userId = cookies.get('discord_user_id');
	if (!userId) throw redirect(302, `/login?return_to=${encodeURIComponent(url.pathname)}`);
	const db = platform?.env?.DB;
	if (!db || !/^\d{17,20}$/.test(params.guildId)) throw error(503, 'Not available');
	const release = await getRelease(db, params.guildId, Number(params.releaseId));
	if (!release) throw error(404, 'Not found');
	const sig = await latestSignatureOf(db, release.id, userId);
	if (!sig) throw error(404, 'You have not signed this.');
	let serverName = 'this server';
	const token = getEnv('DISCORD_BOT_TOKEN', platform);
	if (token)
		try {
			serverName =
				((await createDiscordRestClient(token).guilds.fetch(params.guildId)) as any)
					?.name ?? serverName;
		} catch {
			// The name is only a label on the copy.
		}
	return { db, release, sig, userId, serverName, token, platform };
}

export async function GET(event: any) {
	const { db, release, sig, serverName } = await load(event);
	if (event.url.searchParams.get('format') === 'pdf') {
		const { bytes, input } = await signedRecordPdf(
			db,
			sig,
			release,
			serverName,
			event.url.origin
		);
		return new Response(bytes as unknown as BodyInit, {
			headers: {
				'Content-Type': 'application/pdf',
				'Content-Disposition': `attachment; filename="${recordFileName(input, 'pdf')}"`,
				'Cache-Control': 'no-store',
			},
		});
	}
	const text = await signedRecordText(db, sig, release, serverName);
	if (event.url.searchParams.get('format') === 'txt')
		return new Response(text, {
			headers: {
				'Content-Type': 'text/plain; charset=utf-8',
				'Content-Disposition': `attachment; filename="signed-${release.id}-v${sig.version}.txt"`,
				'Cache-Control': 'no-store',
			},
		});
	const withdrawn = sig.consentWithdrawnAt
		? '<p><strong>You withdrew consent to electronic records. The hosts have been told.</strong></p>'
		: `<form method="POST"><button type="submit">Withdraw consent to electronic records</button>
			<p class="small">This tells the server's hosts you want paper or another copy. It does not cancel what you signed. To end a signature, use /release revoke where the release allows it.</p></form>`;
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(release.name)} · your signed copy</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}
pre{white-space:pre-wrap;word-break:break-word;background:#f4f4f6;color:#111;padding:1rem;border-radius:8px}
.bar{display:flex;gap:.75rem;flex-wrap:wrap;margin:1rem 0}.small{font-size:.85rem;opacity:.75}
@media print{.bar,form{display:none}}</style></head><body>
<h1>${escapeHtml(release.name)}</h1>
<div class="bar"><a href="?format=pdf">Download certificate (PDF)</a><a href="?format=txt">Download as text</a><a href="#" onclick="window.print();return false">Print</a></div>
<pre>${escapeHtml(text)}</pre>${withdrawn}</body></html>`;
	return new Response(html, {
		headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
	});
}

export async function POST(event: any) {
	const { db, release, sig, userId, token } = await load(event);
	const now = nowSeconds();
	const changed = await withdrawConsent(db, release.id, userId, now);
	if (changed) {
		await audit(db, {
			guildId: release.guildId,
			releaseId: release.id,
			userId,
			actorId: userId,
			action: 'consent_withdrawn',
			detail: `v${sig.version}`,
			now,
		});
		const settings = await getSettings(db, release.guildId);
		if (settings.hostChannelId && token)
			await createDiscordRestClient(token)
				.channels.send(settings.hostChannelId, {
					content: `<@${userId}> withdrew consent to electronic records for **${release.name}**. They want a paper or other copy. Their signature still stands.`,
					allowed_mentions: { parse: [] },
				})
				.catch(() => {});
	}
	throw redirect(303, event.url.pathname);
}
