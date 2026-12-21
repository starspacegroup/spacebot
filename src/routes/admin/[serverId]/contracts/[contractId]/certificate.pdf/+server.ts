/** The contract's certificate for the owner: every signer, the trail, the hashes. Full administrators only. */
import { error } from '@sveltejs/kit';
import { contractCertificate, contractFileName } from '$lib/contracts/certificate.js';
import { addEvent, getContract, listEvents, listFields, listSigners } from '$lib/db/contracts.js';
import { requireContractRecords, serverNamer } from '$lib/server/contract-admin.js';

export async function GET(event: any) {
	const denied = await requireContractRecords(event);
	if (denied) throw error(denied.status, denied.message);
	const db = event.platform?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const contract = await getContract(db, event.params.serverId, Number(event.params.contractId));
	if (!contract || contract.status === 'draft') throw error(404, 'Not found');
	const bytes = contractCertificate({
		contract,
		serverName: await serverNamer(event)(contract.guildId),
		signers: await listSigners(db, contract.id),
		fields: await listFields(db, contract.id),
		events: await listEvents(db, contract.id),
		audience: 'owner',
		origin: event.url.origin,
	});
	await addEvent(db, {
		guildId: contract.guildId,
		contractId: contract.id,
		actorId: event.cookies.get('discord_user_id') ?? null,
		action: 'exported',
		detail: 'certificate',
	});
	return new Response(bytes as unknown as BodyInit, {
		headers: {
			'Content-Type': 'application/pdf',
			'Content-Disposition': `attachment; filename="${contractFileName(contract, 'pdf')}"`,
			'Cache-Control': 'no-store',
		},
	});
}
