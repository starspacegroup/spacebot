/** A signer's own copy once they have signed: their answers and the trail, without anyone else's network details. */
import { error } from '@sveltejs/kit';
import { contractCertificate, contractFileName } from '$lib/contracts/certificate.js';
import { TOKEN_SHAPE, hashToken } from '$lib/contracts/engine.js';
import {
	getContractById,
	getSignerByTokenHash,
	listFields,
	listSigners,
} from '$lib/db/contracts.js';
import { serverNamer } from '$lib/server/contract-admin.js';

export async function GET(event: any) {
	const token = String(event.params.token);
	const db = event.platform?.env?.DB;
	if (!db || !TOKEN_SHAPE.test(token)) throw error(404, 'Not found');
	const signer = await getSignerByTokenHash(db, await hashToken(token));
	if (!signer || signer.status !== 'signed') throw error(404, 'Not found');
	// A signer bound to a Discord login needs that login for the copy too.
	if (
		signer.requireLogin &&
		signer.discordUserId &&
		event.cookies.get('discord_user_id') !== signer.discordUserId
	)
		throw error(404, 'Not found');
	const contract = await getContractById(db, signer.contractId);
	if (!contract) throw error(404, 'Not found');
	const all = await listSigners(db, contract.id);
	// Only this signer's own answers and signature, and who else has signed: not their details.
	const bytes = contractCertificate({
		contract,
		serverName: await serverNamer(event)(contract.guildId),
		signers: all.map((s) =>
			s.id === signer.id
				? s
				: {
						...s,
						values: {},
						ip: null,
						userAgent: null,
						loginUserId: null,
						renderedHash: null,
						signedName: s.signedName,
						econsent: '',
					}
		),
		fields: await listFields(db, contract.id),
		events: [],
		audience: 'signer',
		origin: event.url.origin,
	});
	return new Response(bytes as unknown as BodyInit, {
		headers: {
			'Content-Type': 'application/pdf',
			'Content-Disposition': `attachment; filename="${contractFileName(contract, 'pdf')}"`,
			'Cache-Control': 'no-store',
			'X-Robots-Tag': 'noindex',
		},
	});
}
