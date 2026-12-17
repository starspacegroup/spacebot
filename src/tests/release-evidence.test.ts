import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { d1 } from './helpers/d1-sqlite.js';
import {
	addVersion,
	createRelease,
	getRelease,
	getSettings,
	getSignature,
	latestSignatureOf,
	saveSettings,
	withdrawConsent,
} from '../lib/db/releases.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import {
	ECONSENT_CHECKBOX,
	buildSignedRecord,
	cleanEvidence,
	cleanIp,
	diffLines,
	type SignedRecordInput,
} from '../lib/releases/record.js';
import { signRelease, type Ctx } from '../lib/server/release-service.js';
import { signedRecordText } from '../lib/server/release-record.js';

const G = '900000000000000001';
const HOST = '111111111111111111';
const GUEST = '222222222222222222';
const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };
const MIGS = [
	'migrations/0041_live_voice_states.sql',
	'migrations/0127_release_rooms.sql',
	'migrations/0130_release_signature_evidence.sql',
];

function rest() {
	const calls: any[] = [];
	return {
		calls,
		guilds: { fetch: async () => ({ name: 'Show', owner_id: '9', roles: [] }) },
		roles: { create: async () => ({ id: '800000000000000001' }) },
		members: { addRole: async () => {}, fetch: async () => ({ roles: [] }) },
		channels: { send: async (c: string, p: any) => calls.push(['send', c, p.content]) },
		users: { dm: async (u: string, p: any) => calls.push(['dm', u, p.content]) },
	} as any;
}

async function setup(over: any = {}) {
	const db = d1(MIGS, CUT);
	await saveSettings(db, { ...(await getSettings(db, G)), enabled: true });
	const parsed: any = checkRelease({
		...DEFAULT_RELEASE,
		name: 'Guest release',
		counterparty: 'Acme Podcast LLC',
		governingLaw: 'Laws of the State of Maine',
		...over,
	});
	if (!parsed.ok) throw new Error(parsed.errors.join());
	const made: any = await createRelease(db, G, parsed.value, HOST);
	const release = (await getRelease(db, G, made.id))!;
	await addVersion(
		db,
		release,
		{ text: 'Terms for {user.name} on {server.name}.', clauses: [] },
		HOST
	);
	const r = rest();
	const ctx: Ctx = { db, rest: r, origin: 'https://example.test' };
	return { db, release, ctx, r };
}

const shown = (over: any = {}) => ({
	renderedText: 'Terms for Guest on Show.',
	username: 'guest_user',
	displayName: 'Guest',
	econsent: 'checkbox' as const,
	ip: '203.0.113.9',
	userAgent: 'Mozilla/5.0 test',
	...over,
});

describe('signature evidence', () => {
	it('keeps who, what they saw, consent, network and the terms in force', async () => {
		const { ctx, release, db } = await setup();
		const res: any = await signRelease(ctx, release, GUEST, [], {}, 'web', undefined, shown());
		expect(res.ok).toBe(true);
		const sig = (await latestSignatureOf(db, release.id, GUEST))!;
		expect(sig).toMatchObject({
			username: 'guest_user',
			displayName: 'Guest',
			econsent: 'checkbox',
			ip: '203.0.113.9',
			userAgent: 'Mozilla/5.0 test',
			counterparty: 'Acme Podcast LLC',
			governingLaw: 'Laws of the State of Maine',
			renderedText: 'Terms for Guest on Show.',
		});
		expect(sig.renderedHash).toMatch(/^[0-9a-f]{64}$/);
	});

	it('refuses a web signature without the consent box', async () => {
		const { ctx, release, db } = await setup();
		const res: any = await signRelease(
			ctx,
			release,
			GUEST,
			[],
			{},
			'web',
			undefined,
			shown({ econsent: '' })
		);
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/electronically/);
		expect(await latestSignatureOf(db, release.id, GUEST)).toBeNull();
	});

	it('keeps no IP or browser when the owner turned that off', async () => {
		const { ctx, release, db } = await setup({ captureNetwork: false });
		await signRelease(ctx, release, GUEST, [], {}, 'web', undefined, shown());
		const sig = (await latestSignatureOf(db, release.id, GUEST))!;
		expect(sig.ip).toBeNull();
		expect(sig.userAgent).toBeNull();
	});

	it('signs from Discord on the notice, with no network details', async () => {
		const { ctx, release, db } = await setup();
		await signRelease(
			ctx,
			release,
			GUEST,
			[],
			{},
			'discord',
			undefined,
			shown({ econsent: 'notice', ip: null, userAgent: null })
		);
		const sig = (await latestSignatureOf(db, release.id, GUEST))!;
		expect(sig.econsent).toBe('notice');
		expect(sig.ip).toBeNull();
	});

	it('DMs the signer a link to their copy', async () => {
		const { ctx, release, r } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'web', undefined, shown());
		const dm = r.calls.find((c: any[]) => c[0] === 'dm');
		expect(dm[1]).toBe(GUEST);
		expect(dm[2]).toContain(`/sign/${G}/${release.id}/record`);
	});

	it('prints the terms as they were at signing, not as edited since', async () => {
		const { ctx, release, db } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'web', undefined, shown());
		await db
			.prepare('UPDATE releases SET counterparty = ?, governing_law = ? WHERE id = ?')
			.bind('Someone Else Inc', 'Elsewhere', release.id)
			.run();
		const now = (await getRelease(db, G, release.id))!;
		const sig = (await latestSignatureOf(db, release.id, GUEST))!;
		const text = await signedRecordText(db, sig, now, 'Show');
		expect(text).toContain('Acme Podcast LLC');
		expect(text).toContain('Laws of the State of Maine');
		expect(text).not.toContain('Someone Else Inc');
		expect(text).toContain(ECONSENT_CHECKBOX);
		expect(text).toContain('203.0.113.9');
	});

	it('records a consent withdrawal once and leaves the signature standing', async () => {
		const { ctx, release, db } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'web', undefined, shown());
		expect(await withdrawConsent(db, release.id, GUEST, 1_800_000_000)).toBe(true);
		expect(await withdrawConsent(db, release.id, GUEST, 1_800_000_999)).toBe(false);
		const sig = (await latestSignatureOf(db, release.id, GUEST))!;
		expect(sig.status).toBe('active');
		expect(sig.consentWithdrawnAt).toBe(1_800_000_000);
		expect((await getSignature(db, G, sig.id))?.userId).toBe(GUEST);
		expect(await getSignature(db, '900000000000000002', sig.id)).toBeNull();
	});
});

const record = (over: Partial<SignedRecordInput> = {}): SignedRecordInput => ({
	serverName: 'Show',
	releaseName: 'Guest release',
	counterparty: '',
	governingLaw: '',
	version: 2,
	renderedText: 'Body',
	clauses: [],
	userId: GUEST,
	username: null,
	displayName: null,
	signedName: null,
	fieldValues: {},
	method: 'click',
	source: 'web',
	econsent: 'checkbox',
	signedAt: 1_800_000_000,
	expiresAt: 0,
	ip: null,
	userAgent: null,
	textHash: 'a'.repeat(64),
	renderedHash: null,
	status: 'active',
	revokedAt: null,
	revokeReason: null,
	consentWithdrawnAt: null,
	...over,
});

describe('record and diff (properties)', () => {
	it('prints the same record for the same input, and always the ids and hash', () => {
		fc.assert(
			fc.property(
				fc.string(),
				fc.array(fc.string({ maxLength: 40 }), { maxLength: 5 }),
				fc.integer({ min: 1, max: 99 }),
				(body, clauses, version) => {
					const a = buildSignedRecord(record({ renderedText: body, clauses, version }));
					expect(a).toBe(
						buildSignedRecord(record({ renderedText: body, clauses, version }))
					);
					expect(a).toContain(GUEST);
					expect(a).toContain('a'.repeat(64));
					expect(a).toContain(`Version: ${version}`);
				}
			)
		);
	});

	it('omits network lines when none were kept', () => {
		const text = buildSignedRecord(record());
		expect(text).not.toContain('IP address');
		expect(text).not.toContain('Browser');
	});

	it('a diff rebuilds both texts', () => {
		const lines = fc.array(
			fc.string({ maxLength: 12 }).filter((l) => !l.includes('\n')),
			{
				maxLength: 30,
			}
		);
		fc.assert(
			fc.property(lines, lines, (a, b) => {
				const before = a.join('\n');
				const after = b.join('\n');
				const d = diffLines(before, after);
				expect(
					d
						.filter((x) => x.kind !== 'add')
						.map((x) => x.text)
						.join('\n')
				).toBe(before.split('\n').join('\n'));
				expect(
					d
						.filter((x) => x.kind !== 'del')
						.map((x) => x.text)
						.join('\n')
				).toBe(after.split('\n').join('\n'));
			})
		);
	});

	it('identical texts diff to all-same', () => {
		expect(diffLines('a\nb', 'a\nb').every((l) => l.kind === 'same')).toBe(true);
	});

	it('cleaned values hold no control characters and respect the cap', () => {
		fc.assert(
			fc.property(fc.string(), fc.integer({ min: 1, max: 50 }), (s, max) => {
				const v = cleanEvidence(s, max);
				if (v !== null) {
					expect(/[\u0000-\u001f\u007f]/.test(v)).toBe(false);
					expect(v.length).toBeLessThanOrEqual(max);
				}
			})
		);
	});

	it('accepts IPv4 and IPv6, rejects anything else', () => {
		expect(cleanIp('203.0.113.9')).toBe('203.0.113.9');
		expect(cleanIp('2001:db8::1')).toBe('2001:db8::1');
		expect(cleanIp('<script>')).toBeNull();
		expect(cleanIp('')).toBeNull();
		expect(cleanIp('a'.repeat(60))).toBeNull();
	});
});
