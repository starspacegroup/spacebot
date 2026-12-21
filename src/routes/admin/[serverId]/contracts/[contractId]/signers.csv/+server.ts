/** Who signed what, and the answers they gave, as a CSV. Full administrators only. */
import { error } from '@sveltejs/kit';
import { getContract, listFields, listSigners } from '$lib/db/contracts.js';
import { csvCell } from '$lib/server/release-admin.js';
import { requireContractRecords } from '$lib/server/contract-admin.js';

export async function GET(event: any) {
	const denied = await requireContractRecords(event);
	if (denied) throw error(denied.status, denied.message);
	const db = event.platform?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const contract = await getContract(db, event.params.serverId, Number(event.params.contractId));
	if (!contract || contract.status === 'draft') throw error(404, 'Not found');
	const signers = await listSigners(db, contract.id);
	const fields = await listFields(db, contract.id);
	const keys = [...new Set(fields.map((f) => f.key))];
	const iso = (n: number | null) => (n ? new Date(n * 1000).toISOString() : '');
	const head = [
		'position',
		'name',
		'role',
		'discord_user_id',
		'status',
		'signed_name',
		'signed_at',
		'declined_at',
		'decline_reason',
		'ip',
		'user_agent',
		'text_hash',
		...keys,
	];
	const rows = signers.map((s) =>
		[
			s.position + 1,
			s.name,
			s.roleLabel,
			s.discordUserId ?? '',
			s.status,
			s.signedName ?? '',
			iso(s.signedAt),
			iso(s.declinedAt),
			s.declineReason ?? '',
			s.ip ?? '',
			s.userAgent ?? '',
			s.renderedHash ?? '',
			...keys.map((k) => s.values[k] ?? ''),
		]
			.map(csvCell)
			.join(',')
	);
	return new Response([head.map(csvCell).join(','), ...rows].join('\n'), {
		headers: {
			'Content-Type': 'text/csv; charset=utf-8',
			'Content-Disposition': `attachment; filename="contract-${contract.id}-signers.csv"`,
			'Cache-Control': 'no-store',
		},
	});
}
