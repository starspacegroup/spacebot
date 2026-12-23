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
	'manager-records': { [A]: { permissions: MANAGE_GUILD } },
};
vi.mock('$lib/discord/guilds.js', async (orig) => ({
	...(await orig<any>()),
	getUserGuilds: async () => [{ id: A }, { id: B }],
	verifyGuildAdmin: async (serverId: string, token?: string) => {
		const guild = token ? PERMS[token]?.[serverId] : undefined;
		return guild ? { authorized: true, guild } : { authorized: false };
	},
}));
vi.mock('$lib/server/superadmin-guard.js', () => ({ checkIsSuperAdmin: () => false }));

// Roles the server picked on Settings, and the roles each member holds in Discord.
const R_REL = '700000000000000001';
const R_CON = '700000000000000002';
const R_REC = '700000000000000003';
const R_B = '700000000000000009';
const SETTINGS: Record<string, any> = {
	[A]: {
		manageReleases: { roles: [R_REL] },
		manageContracts: { roles: [R_CON] },
		downloadRecords: { roles: [R_REC] },
	},
	[B]: { downloadRecords: { roles: [R_B] } },
};
const MEMBERS: Record<string, string[]> = {
	'role-releases': [R_REL],
	'role-contracts': [R_CON],
	'role-records': [R_REC],
	'role-of-b': [R_B],
	'manager-a': [],
	'manager-records': [R_REC],
	plain: [],
};
vi.mock('$lib/db/settings.js', () => ({
	getGuildSettings: async (_db: unknown, g: string) => ({ permission_settings: SETTINGS[g] }),
}));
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

const USER_IDS: Record<string, string> = {};
const userFor = (token: string) =>
	(USER_IDS[token] ??= String(800000000000000000n + BigInt(Object.keys(USER_IDS).length + 1)));
const ROLES_BY_USER = () =>
	Object.fromEntries(Object.entries(MEMBERS).map(([t, r]) => [userFor(t), r]));

vi.stubGlobal(
	'fetch',
	vi.fn(async (url: string) => {
		const m = /\/members\/(\d+)$/.exec(String(url));
		const roles = m ? (ROLES_BY_USER()[m[1]] ?? []) : [];
		return new Response(JSON.stringify({ roles }), { status: 200 });
	})
);

const ev = (db: any, serverId: string, id: number, key: string, token?: string) => ({
	params: { serverId, releaseId: String(id), contractId: String(id) },
	url: new URL('https://x.test/x'),
	cookies: {
		get: (n: string) =>
			n === 'discord_user_id' ? (token === undefined ? undefined : userFor(token)) : token,
		set: () => {},
	},
	platform: { env: { DB: db, DISCORD_BOT_TOKEN: 'bot' } },
	parent: async () => ({
		adminGuilds: [],
		memberGuilds: [{ id: A, name: 'A', features: {} }],
	}),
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

describe('roles the server picked', () => {
	it('open signed records only for the records role, and each editor only for its own role', async () => {
		const { db, releases, contractId } = await world();
		const rel = (who: string, path: string) =>
			status(path, ev(db, A, releases[A], 'release', who));
		const con = (who: string, path: string) =>
			status(path, ev(db, A, contractId, 'contract', who));
		// downloads: the records role only
		for (const p of [
			'releases/[releaseId]/records.zip',
			'releases/[releaseId]/signatures.csv',
		]) {
			expect(await rel('role-records', p), p).toBe(200);
			expect(await rel('role-releases', p), `${p} with the releases role`).toBe(403);
			expect(await rel('role-contracts', p), `${p} with the contracts role`).toBe(403);
			expect(await rel('plain', p), `${p} with no role`).toBe(403);
		}
		for (const p of [
			'contracts/[contractId]/certificate.pdf',
			'contracts/[contractId]/signers.csv',
		]) {
			expect(await con('role-records', p), p).toBe(200);
			expect(await con('role-contracts', p), `${p} with the contracts role`).toBe(403);
			expect(await con('role-releases', p), `${p} with the releases role`).toBe(403);
		}
	});

	it('guards the release and contract pages by their own role', async () => {
		const { db, releases, contractId } = await world();
		const { releaseAdminGuard, requireReleases } =
			await import('../lib/server/release-admin.js');
		const { contractAdminGuard, requireContracts } =
			await import('../lib/server/contract-admin.js');
		const e = (who: string) => ev(db, A, releases[A], 'x', who) as any;
		expect(await requireReleases(e('role-releases'))).toBeNull();
		expect(await requireReleases(e('role-contracts'))).not.toBeNull();
		expect(await requireReleases(e('role-records'))).not.toBeNull();
		expect(await requireContracts(e('role-contracts'))).toBeNull();
		expect(await requireContracts(e('role-releases'))).not.toBeNull();
		expect((await releaseAdminGuard(e('role-releases'))).userId).toBeTruthy();
		await expect(releaseAdminGuard(e('role-contracts'))).rejects.toMatchObject({ status: 302 });
		expect((await contractAdminGuard(e('role-contracts'))).userId).toBeTruthy();
		await expect(contractAdminGuard(e('plain'))).rejects.toMatchObject({ status: 302 });
		void contractId;
	});

	it('does not carry over: a role saved for another server, or Manage Server alone, opens nothing', async () => {
		const { db, releases, contractId } = await world();
		const { requireReleases, requireRecords } = await import('../lib/server/release-admin.js');
		const { requireContracts } = await import('../lib/server/contract-admin.js');
		const e = (who: string) => ev(db, A, releases[A], 'x', who) as any;
		for (const who of ['role-of-b', 'manager-a'])
			for (const check of [requireReleases, requireContracts, requireRecords])
				expect(await check(e(who)), who).not.toBeNull();
		// Manage Server plus the records role does open records, and nothing else
		expect(await requireRecords(e('manager-records'))).toBeNull();
		expect(await requireReleases(e('manager-records'))).not.toBeNull();
		expect(await requireContracts(e('manager-records'))).not.toBeNull();
		void contractId;
	});

	it('keeps the server-level pages (brand, YouTube) for full administrators', async () => {
		const { db, releases } = await world();
		const { tokenAdminGuard } = await import('../lib/server/token-admin.js');
		const e = (who: string) =>
			({
				...ev(db, A, releases[A], 'x', who),
				parent: async () => ({ adminGuilds: [] }),
			}) as any;
		await expect(tokenAdminGuard(e('role-releases'))).rejects.toMatchObject({ status: 302 });
		const { requireFullAdmin } = await import('../lib/server/token-admin.js');
		expect(await requireFullAdmin(e('role-releases'))).not.toBeNull();
		expect(await requireFullAdmin(e('role-records'))).not.toBeNull();
	});
});

describe('what a role may see and change', () => {
	const R = (p: string) => `../routes/admin/[serverId]/${p}`;

	it('keeps signer IPs, typed names and answers for the records role, in both editors', async () => {
		const { db, releases, contractId } = await world();
		db.raw.exec(
			`INSERT INTO release_signatures (release_id, guild_id, user_id, version_id, version, text_hash, signed_at, method, signed_name, field_values, ip)
			 VALUES (${releases[A]}, '${A}', '800000000000000099', 1, 1, 'h', 1, 'typed', 'Jane Q Public', '{"email":"j@x.test"}', '203.0.113.50')`
		);
		db.raw.exec(`UPDATE contract_signers SET ip = '203.0.113.60', signed_name = 'Jo Typed'`);
		const rel = await import('../routes/admin/[serverId]/releases/[releaseId]/+page.server.js');
		const con =
			await import('../routes/admin/[serverId]/contracts/[contractId]/+page.server.js');
		// the same member holds the records role and the releases role
		MEMBERS['both'] = [R_REL, R_REC, R_CON];
		for (const [who, sees] of [
			['role-releases', false],
			['both', true],
		] as const) {
			const r: any = await rel.load(ev(db, A, releases[A], 'release', who));
			expect(r.signatures).toHaveLength(1);
			expect(r.signatures[0].ip, who).toBe(sees ? '203.0.113.50' : null);
			expect(r.signatures[0].signedName, who).toBe(sees ? 'Jane Q Public' : null);
			expect(r.signatures[0].fieldValues, who).toEqual(sees ? { email: 'j@x.test' } : {});
			expect(r.signatures[0].status, who).toBe('active');
		}
		for (const [who, sees] of [
			['role-contracts', false],
			['both', true],
		] as const) {
			const c: any = await con.load(ev(db, A, contractId, 'contract', who));
			expect(c.signers[0].ip, who).toBe(sees ? '203.0.113.60' : null);
			expect(c.signers[0].tokenHash, who).toBeUndefined();
		}
	});

	it('keeps server-level actions with full administrators: agent tokens, settings, billing cap, delete', async () => {
		const { db, releases } = await world();
		const list = await import(R('releases/+page.server.js'));
		const one = await import(R('releases/[releaseId]/+page.server.js'));
		const asRole = (extra: object = {}) =>
			({
				...ev(db, A, releases[A], 'release', 'role-releases'),
				request: { formData: async () => new FormData() },
				...extra,
			}) as any;
		const status = async (fn: any) => (await fn(asRole()))?.status;
		for (const name of ['settings', 'agentCreate', 'usageCap', 'usageAccess', 'agentRevoke'])
			expect(await status(list.actions[name]), name).toBe(403);
		expect(await status(one.actions.delete), 'delete a release').toBe(403);
		// a full administrator still passes the same check
		const admin = { ...asRole(), cookies: ev(db, A, 1, 'x', 'admin-a').cookies };
		expect((await list.actions.agentRevoke(admin))?.status).not.toBe(403);
	});
});
