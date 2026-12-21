import { error } from '@sveltejs/kit';
import { findSignaturesByHash, getRelease } from '$lib/db/releases.js';
import { findContractSignaturesByHash } from '$lib/db/contracts.js';

/**
 * Does a signature with this hash exist? Public, and shows no personal data: the hash is the
 * secret, because it covers the text with the signer's own name filled in. It says which release
 * and server, when it was signed, and whether it still stands.
 */
export async function load({ params, platform }: any) {
	const db = platform?.env?.DB;
	if (!db) throw error(503, 'Not available');
	const hash = String(params.hash).toLowerCase();
	const found = await findSignaturesByHash(db, hash);
	if (!found.length) {
		// Not a release signature: it may be a contract signer's, or a contract's own text hash.
		const contract = (await findContractSignaturesByHash(db, hash))[0];
		if (!contract) return { hash, found: null };
		const server = await db
			.prepare('SELECT name FROM guild_metadata WHERE guild_id = ?')
			.bind(contract.guildId)
			.first()
			.catch(() => null);
		return {
			hash,
			found: {
				releaseName: contract.title,
				serverName: server?.name ?? 'a Discord server',
				signedAt: contract.signedAt,
				version: 1,
				status: contract.contractStatus,
				revokedAt: null,
				others: 0,
			},
		};
	}
	const sig = found[0];
	const release = await getRelease(db, sig.guildId, sig.releaseId);
	const server = await db
		.prepare('SELECT name FROM guild_metadata WHERE guild_id = ?')
		.bind(sig.guildId)
		.first()
		.catch(() => null);
	return {
		hash,
		found: {
			releaseName: release?.name ?? 'a release',
			serverName: server?.name ?? 'a Discord server',
			signedAt: sig.signedAt,
			version: sig.version,
			status: sig.status,
			revokedAt: sig.revokedAt,
			others: found.length - 1,
		},
	};
}
