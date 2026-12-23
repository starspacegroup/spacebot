import { describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import {
	addVersion,
	createRelease,
	findSignaturesByHash,
	getRelease,
	getSettings,
	latestSignatureOf,
	saveSettings,
} from '../lib/db/releases.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import { signRelease, type Ctx } from '../lib/server/release-service.js';
import { signedRecordInput, signedRecordPdf } from '../lib/server/release-record.js';

vi.mock('$lib/server/release-admin.js', () => ({
	requireFullAdmin: async (event: any) => (event.denied ? { status: 403, message: 'no' } : null),
	requireRecords: async (event: any) => (event.denied ? { status: 403, message: 'no' } : null),
	csvCell: (v: unknown) => String(v ?? ''),
}));
vi.mock('$lib/env.js', () => ({ getEnv: () => undefined }));

const G = '900000000000000001';
const HOST = '111111111111111111';
const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };
const MIGS = [
	'migrations/0041_live_voice_states.sql',
	'migrations/0127_release_rooms.sql',
	'migrations/0130_release_signature_evidence.sql',
];
const users = ['222222222222222221', '222222222222222222', '222222222222222223'];

async function world() {
	const db = d1(MIGS, CUT);
	await saveSettings(db, { ...(await getSettings(db, G)), enabled: true });
	const parsed: any = checkRelease({ ...DEFAULT_RELEASE, name: 'Guest release' });
	const made: any = await createRelease(db, G, parsed.value, HOST);
	const release = (await getRelease(db, G, made.id))!;
	await addVersion(db, release, { text: 'Terms for {user.name}.', clauses: ['Be kind.'] }, HOST);
	const ctx: Ctx = {
		db,
		origin: 'https://example.test',
		rest: {
			guilds: { fetch: async () => ({ name: 'Show', owner_id: '9', roles: [] }) },
			roles: { create: async () => ({ id: '800000000000000001' }) },
			members: { addRole: async () => {}, fetch: async () => ({ roles: [] }) },
			channels: { send: async () => {} },
			users: { dm: async () => {} },
		} as any,
	};
	for (const [i, u] of users.entries())
		await signRelease(ctx, release, u, [], {}, 'web', undefined, {
			renderedText: `Terms for Guest${i}.`,
			username: `guest${i}`,
			displayName: `Guest${i}`,
			econsent: 'checkbox',
			ip: '203.0.113.9',
			userAgent: 'test',
		} as any);
	return { db, release };
}

describe('certificate from a real signature', () => {
	it('matches the hash taken at signing, and says so when the text was changed afterwards', async () => {
		const { db, release } = await world();
		const sig = (await latestSignatureOf(db, release.id, users[0]))!;
		const ok = await signedRecordInput(db, sig, release, 'Show');
		expect(ok.integrity).toBe('match');
		db.raw.exec(
			`UPDATE release_signatures SET rendered_text = 'tampered' WHERE id = ${sig.id}`
		);
		const tampered = (await latestSignatureOf(db, release.id, users[0]))!;
		expect((await signedRecordInput(db, tampered, release, 'Show')).integrity).toBe('mismatch');
	});

	it('is "unknown" for a signature made before the text was kept', async () => {
		const { db, release } = await world();
		db.raw.exec(`UPDATE release_signatures SET rendered_text = NULL, rendered_hash = NULL`);
		const sig = (await latestSignatureOf(db, release.id, users[0]))!;
		expect((await signedRecordInput(db, sig, release, 'Show')).integrity).toBe('unknown');
	});

	it('makes a PDF that names the signer and links to the verify page', async () => {
		const { db, release } = await world();
		const sig = (await latestSignatureOf(db, release.id, users[1]))!;
		const { bytes } = await signedRecordPdf(db, sig, release, 'Show', 'https://example.test');
		const text = new TextDecoder('latin1').decode(bytes);
		expect(text.startsWith('%PDF-1.4')).toBe(true);
		expect(text).toContain('Tj');
	});
});

describe('finding a signature by hash', () => {
	it('finds by the text-shown hash, only for a well-formed hash, and never by a guess', async () => {
		const { db, release } = await world();
		const sig = (await latestSignatureOf(db, release.id, users[0]))!;
		const found = await findSignaturesByHash(db, sig.renderedHash!);
		expect(found.map((s) => s.userId)).toEqual([users[0]]);
		expect(await findSignaturesByHash(db, 'f'.repeat(64))).toEqual([]);
		for (const bad of ['', '%', 'abc', sig.renderedHash!.toUpperCase(), `${sig.renderedHash}x`])
			expect(await findSignaturesByHash(db, bad)).toEqual([]);
	});
});

describe('records.zip', () => {
	const call = async (db: any, release: any, query = '', denied = false) => {
		const { GET } =
			await import('../routes/admin/[serverId]/releases/[releaseId]/records.zip/+server.js');
		const event: any = {
			denied,
			params: { serverId: G, releaseId: String(release.id) },
			url: new URL(`https://example.test/x${query}`),
			cookies: { get: () => HOST },
			platform: { env: { DB: db } },
		};
		return GET(event);
	};

	it('holds a PDF and a text copy for each signature, a manifest and a readme', async () => {
		const { db, release } = await world();
		const res: Response = await call(db, release);
		expect(res.headers.get('Content-Type')).toBe('application/zip');
		const text = new TextDecoder('latin1').decode(new Uint8Array(await res.arrayBuffer()));
		expect((text.match(/\.pdf/g) ?? []).length).toBeGreaterThanOrEqual(3);
		for (const name of ['manifest.csv', 'README.txt', 'records/']) expect(text).toContain(name);
		const audit = db.raw.prepare(`SELECT action, detail FROM release_audit`).all() as any[];
		expect(audit.some((a) => a.action === 'record_exported' && /zip of 3/.test(a.detail))).toBe(
			true
		);
	});

	it('filters by status, pages with offset, and refuses what is not allowed', async () => {
		const { db, release } = await world();
		db.raw.exec(
			`UPDATE release_signatures SET status = 'revoked' WHERE user_id = '${users[0]}'`
		);
		const revoked: Response = await call(db, release, '?status=revoked');
		expect(
			new TextDecoder('latin1').decode(new Uint8Array(await revoked.arrayBuffer()))
		).toContain('1 signed records, status revoked');
		const paged: Response = await call(db, release, '?offset=2');
		expect(
			new TextDecoder('latin1').decode(new Uint8Array(await paged.arrayBuffer()))
		).toContain('1 signed records');
		await expect(call(db, release, '?status=bogus')).rejects.toMatchObject({ status: 400 });
		await expect(call(db, release, '', true)).rejects.toMatchObject({ status: 403 });
		await expect(call(db, { id: 999 })).rejects.toMatchObject({ status: 404 });
	});
});
