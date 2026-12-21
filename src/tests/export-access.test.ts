/**
 * The signed-record downloads (release records.zip and signatures.csv, contract certificate.pdf and
 * signers.csv) carry names, IPs and signed text. They must reach a server's own administrators and
 * nobody else, and only for that server's own records. This runs the real access check; only
 * Discord's answer about a person's permissions is faked.
 */
import { describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { createRelease, saveSettings, getSettings } from '../lib/db/releases.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import { checkContract } from '../lib/contracts/engine.js';
import { createDraft, sendContract } from '../lib/server/contract-service.js';
import { getContract } from '../lib/db/contracts.js';

const A = '900000000000000001';
const B = '900000000000000002';
const ADMINISTRATOR = String(1n << 3n);
const MANAGE_GUILD = String(1n << 5n);

// who holds which permission where
const PERMS: Record<string, Record<string, { permissions: string; owner?: boolean }>> = {
	'owner-a': { [A]: { permissions: '0', owner: true } },
	'admin-a': { [A]: { permissions: ADMINISTRATOR } },
	'manager-a': { [A]: { permissions: MANAGE_GUILD } },
	'admin-b': { [B]: { permissions: ADMINISTRATOR } },
};
vi.mock('$lib/discord/guilds.js', async (orig) => ({
	...(await orig<any>()),
	verifyGuildAdmin: async (serverId: string, token?: string) => {
		const guild = token ? PERMS[token]?.[serverId] : undefined;
		return guild ? { authorized: true, guild } : { authorized: false };
	},
}));
vi.mock('$lib/server/superadmin-guard.js', () => ({ checkIsSuperAdmin: () => false }));
vi.mock('$lib/env.js', () => ({ getEnv: () => undefined }));

const MIGS = [
	'migrations/0041_live_voice_states.sql',
	'migrations/0127_release_rooms.sql',
	'migrations/0130_release_signature_evidence.sql',
	'migrations/0131_contracts.sql',
];
const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };

async function world() {
	const db = d1(MIGS, CUT);
	const releases: Record<string, number> = {};
	for (const g of [A, B]) {
		await saveSettings(db, { ...(await getSettings(db, g)), enabled: true });
		const parsed: any = checkRelease({ ...DEFAULT_RELEASE, name: `Release ${g.slice(-1)}` });
		releases[g] = ((await createRelease(db, g, parsed.value, '1')) as any).id;
	}
	const ctx = { db, rest: null, origin: 'https://x.test' };
	const made: any = await createDraft(
		ctx as any,
		A,
		(
			checkContract({
				title: 'NDA',
				body: 'Hello {signer.name}',
				signers: [{ name: 'Jo' }],
				fields: [],
			}) as any
		).value,
		'1'
	);
	await sendContract(ctx as any, (await getContract(db, A, made.id))!, '1');
	return { db, releases, contractId: made.id as number };
}

const ev = (db: any, serverId: string, id: number, key: string, token?: string, user = '1') => ({
	params: { serverId, releaseId: String(id), contractId: String(id) },
	url: new URL('https://x.test/x'),
	cookies: {
		get: (n: string) =>
			n === 'discord_user_id' ? (token === undefined ? undefined : user) : token,
	},
	platform: { env: { DB: db } },
	_key: key,
});

const ROUTES = (releaseA: number, contractA: number) =>
	[
		['release records.zip', 'releases/[releaseId]/records.zip', 'release', releaseA],
		['release signatures.csv', 'releases/[releaseId]/signatures.csv', 'release', releaseA],
		[
			'contract certificate.pdf',
			'contracts/[contractId]/certificate.pdf',
			'contract',
			contractA,
		],
		['contract signers.csv', 'contracts/[contractId]/signers.csv', 'contract', contractA],
	] as const;

const HANDLERS: Record<string, () => Promise<any>> = {
	'releases/[releaseId]/records.zip': () =>
		import('../routes/admin/[serverId]/releases/[releaseId]/records.zip/+server.js'),
	'releases/[releaseId]/signatures.csv': () =>
		import('../routes/admin/[serverId]/releases/[releaseId]/signatures.csv/+server.js'),
	'contracts/[contractId]/certificate.pdf': () =>
		import('../routes/admin/[serverId]/contracts/[contractId]/certificate.pdf/+server.js'),
	'contracts/[contractId]/signers.csv': () =>
		import('../routes/admin/[serverId]/contracts/[contractId]/signers.csv/+server.js'),
};

async function status(path: string, event: any): Promise<number> {
	const { GET } = await HANDLERS[path]();
	try {
		const res: Response = await GET(event);
		return res.status;
	} catch (e: any) {
		return e.status ?? 500;
	}
}

describe('signed-record downloads', () => {
	it('refuse anyone who is not signed in, and anyone who is not a full administrator of that server', async () => {
		const { db, releases, contractId } = await world();
		for (const [name, path, kind, id] of ROUTES(releases[A], contractId)) {
			const e = (token?: string, server = A) => ev(db, server, id as number, kind, token);
			expect(await status(path, e(undefined)), `${name}: signed out`).toBe(401);
			expect(await status(path, e('nobody')), `${name}: unknown person`).toBe(403);
			expect(await status(path, e('admin-b')), `${name}: admin of another server`).toBe(403);
			expect(await status(path, e('manager-a')), `${name}: Manage Server only`).toBe(403);
		}
	});

	it('serve the server’s owner and its administrators', async () => {
		const { db, releases, contractId } = await world();
		for (const [name, path, kind, id] of ROUTES(releases[A], contractId))
			for (const who of ['owner-a', 'admin-a'])
				expect(
					await status(path, ev(db, A, id as number, kind, who)),
					`${name}: ${who}`
				).toBe(200);
	});

	it('never return another server’s record, even to an administrator, by asking with its id', async () => {
		const { db, releases, contractId } = await world();
		// admin-b is a full administrator of server B and asks for server A's records under B's address
		for (const [name, path, kind, id] of ROUTES(releases[A], contractId))
			expect(await status(path, ev(db, B, id as number, kind, 'admin-b')), name).toBe(404);
		// and the address of server A with another server's release id
		expect(
			await status(
				'releases/[releaseId]/records.zip',
				ev(db, A, releases[B], 'release', 'admin-a')
			)
		).toBe(404);
	});
});
