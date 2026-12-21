import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { checkContract, type ContractInput } from '../lib/contracts/engine.js';
import {
	getContract,
	listEvents,
	listFields,
	listSigners,
	updateDraft,
	deleteDraft,
	listContracts,
	statusCounts,
	saveTemplate,
	getTemplate,
	findContractSignaturesByHash,
	contractToInput,
} from '../lib/db/contracts.js';
import {
	createDraft,
	declineContract,
	duplicate,
	newLink,
	openLink,
	resend,
	sendContract,
	signContract,
	sweepContracts,
	voidContract,
	type Ctx,
} from '../lib/server/contract-service.js';
import { contractCertificate } from '../lib/contracts/certificate.js';

const G = '900000000000000001';
const OWNER = '111111111111111111';
const JO = '300000000000000001';
const names = async () => 'Show';

function world() {
	const db = d1(['migrations/0131_contracts.sql']);
	const sent: any[] = [];
	const rest = {
		users: { dm: async (u: string, p: any) => void sent.push(['dm', u, p.content]) },
		channels: { send: async (c: string, p: any) => void sent.push(['channel', c, p.content]) },
		guilds: { fetch: async () => ({ name: 'Show' }) },
	};
	const ctx: Ctx = { db, rest, origin: 'https://example.test' };
	return { db, ctx, sent };
}

const input = (over: any = {}): ContractInput => {
	const r: any = checkContract({
		title: 'NDA',
		body: 'Terms for {signer.name} ({signer.role}) at {server.name}.',
		counterparty: 'Acme',
		signers: [
			{ name: 'Jo', roleLabel: 'Guest', discordUserId: JO, requireLogin: false },
			{ name: 'Sam', roleLabel: 'Host' },
		],
		fields: [{ label: 'Company', kind: 'text', signerPosition: 0 }],
		...over,
	});
	if (!r.ok) throw new Error(r.errors.join());
	return r.value;
};

async function draft(ctx: Ctx, over: any = {}) {
	const made: any = await createDraft(ctx, G, input(over), OWNER);
	return (await getContract(ctx.db, G, made.id))!;
}

const tokenFrom = (links: any[], i: number) => links[i].link.split('/').pop() as string;
const sign = (ctx: Ctx, token: string, over: any = {}) =>
	signContract(ctx, token, {
		signedName: 'Jo Doe',
		consent: true,
		values: { company: 'Acme' },
		ip: '203.0.113.9',
		userAgent: 'test',
		userId: null,
		serverNameFor: names,
		...over,
	});

describe('drafts', () => {
	it('can be changed and deleted, and a sent contract cannot', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx);
		expect(await updateDraft(db, G, c.id, input({ title: 'NDA v2' }))).toBe(true);
		expect((await getContract(db, G, c.id))!.title).toBe('NDA v2');
		expect((await listSigners(db, c.id)).map((s) => s.name)).toEqual(['Jo', 'Sam']);
		await sendContract(ctx, (await getContract(db, G, c.id))!, OWNER);
		expect(await updateDraft(db, G, c.id, input({ title: 'sneaky' }))).toBe(false);
		expect(await deleteDraft(db, G, c.id)).toBe(false);
		const other = await draft(ctx);
		expect(await deleteDraft(db, G, other.id)).toBe(true);
	});

	it('refuses to send without text or signers, and never twice', async () => {
		const { ctx } = world();
		const empty = await draft(ctx, { body: '', signers: [] });
		const r: any = await sendContract(ctx, empty, OWNER);
		expect(r.ok).toBe(false);
		expect(r.errors.join(' ')).toContain('text');
		const ok = await draft(ctx);
		expect((await sendContract(ctx, ok, OWNER)).ok).toBe(true);
		expect((await sendContract(ctx, ok, OWNER)).ok).toBe(false);
	});
});

describe('sending', () => {
	it('freezes the text by its hash, makes a link for each signer, and messages the Discord one', async () => {
		const { ctx, db, sent } = world();
		const c = await draft(ctx, { reminderDays: 0, expiryDays: 7 });
		const r: any = await sendContract(ctx, c, OWNER);
		expect(r.ok).toBe(true);
		expect(r.links).toHaveLength(2);
		expect(r.links[0].messaged).toBe(true);
		expect(r.links[1].messaged).toBeNull();
		expect(sent.filter((m) => m[0] === 'dm' && m[1] === JO)).toHaveLength(1);
		const after = (await getContract(db, G, c.id))!;
		expect(after.status).toBe('sent');
		expect(after.bodyHash).toMatch(/^[0-9a-f]{64}$/);
		expect(after.expiresAt).toBe(after.sentAt! + 7 * 86400);
		const hashes = (await listSigners(db, c.id)).map((s) => s.tokenHash);
		expect(hashes.every((h) => /^[0-9a-f]{64}$/.test(h!))).toBe(true);
		expect(JSON.stringify(hashes)).not.toContain(tokenFrom(r.links, 0));
	});

	it('in order, messages only the first signer, then the next as each signs', async () => {
		const { ctx, sent } = world();
		const c = await draft(ctx, {
			order: 'sequential',
			signers: [
				{ name: 'A', discordUserId: JO },
				{ name: 'B', discordUserId: '300000000000000002' },
			],
			fields: [],
		});
		const r: any = await sendContract(ctx, c, OWNER);
		expect(sent.filter((m) => m[0] === 'dm').map((m) => m[1])).toEqual([JO]);
		const second = tokenFrom(r.links, 1);
		expect((await openLink(ctx, second, null, names)).ok).toBe(false);
		expect(((await openLink(ctx, second, null, names)) as any).problem).toBe('notYet');
		await sign(ctx, tokenFrom(r.links, 0));
		expect(sent.filter((m) => m[0] === 'dm' && m[1] === '300000000000000002')).toHaveLength(1);
		expect((await openLink(ctx, second, null, names)).ok).toBe(true);
	});
});

describe('signing', () => {
	it('keeps what was shown, the answers, consent, and the network, and completes when all have signed', async () => {
		const { ctx, db, sent } = world();
		const r: any = await sendContract(ctx, await draft(ctx), OWNER);
		const first: any = await sign(ctx, tokenFrom(r.links, 0));
		expect(first).toEqual({ ok: true, completed: false });
		const jo = (await listSigners(db, 1))[0];
		expect(jo).toMatchObject({
			status: 'signed',
			signedName: 'Jo Doe',
			econsent: 'checkbox',
			ip: '203.0.113.9',
		});
		expect(jo.renderedText).toContain('Terms for Jo (Guest) at Show.');
		expect(jo.values).toEqual({ company: 'Acme' });
		expect(jo.renderedHash).toMatch(/^[0-9a-f]{64}$/);
		const second: any = await sign(ctx, tokenFrom(r.links, 1), {
			signedName: 'Sam Roe',
			values: {},
		});
		expect(second.completed).toBe(true);
		expect((await getContract(db, G, 1))!.status).toBe('completed');
		expect(sent.some((m) => String(m[2]).includes('fully signed'))).toBe(true);
		const actions = (await listEvents(db, 1)).map((e) => e.action);
		expect(actions).toEqual(expect.arrayContaining(['sent', 'viewed', 'signed', 'completed']));
	});

	it('refuses a second signature, a bad submission, a wrong account, and a missing login', async () => {
		const { ctx } = world();
		const c = await draft(ctx, {
			signers: [{ name: 'Jo', discordUserId: JO, requireLogin: true }],
			fields: [{ label: 'Company', kind: 'text', signerPosition: 0 }],
		});
		const r: any = await sendContract(ctx, c, OWNER);
		const t = tokenFrom(r.links, 0);
		expect(((await openLink(ctx, t, null, names)) as any).problem).toBe('login');
		expect(((await openLink(ctx, t, '999999999999999999', names)) as any).problem).toBe(
			'wrongAccount'
		);
		const bad: any = await sign(ctx, t, { userId: JO, signedName: 'J', values: {} });
		expect(bad.ok).toBe(false);
		expect(bad.errors.join(' ')).toContain('full name');
		expect((await sign(ctx, t, { userId: JO })).ok).toBe(true);
		const again: any = await sign(ctx, t, { userId: JO });
		expect(again.ok).toBe(false);
	});

	it('records no network details when the contract says not to', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx, {
			captureNetwork: false,
			signers: [{ name: 'Jo' }],
			fields: [],
		});
		const r: any = await sendContract(ctx, c, OWNER);
		await sign(ctx, tokenFrom(r.links, 0), { values: {} });
		const jo = (await listSigners(db, 1))[0];
		expect(jo.ip).toBeNull();
		expect(jo.userAgent).toBeNull();
	});

	it('a made-up link finds nothing', async () => {
		const { ctx } = world();
		expect(((await openLink(ctx, 'x'.repeat(43), null, names)) as any).problem).toBe(
			'notFound'
		);
	});
});

describe('declining, voiding and expiry', () => {
	it('a decline closes the contract and tells the owner, and nobody can sign after', async () => {
		const { ctx, db, sent } = world();
		const r: any = await sendContract(ctx, await draft(ctx), OWNER);
		expect(
			(
				await declineContract(ctx, tokenFrom(r.links, 0), 'not for me', {
					ip: null,
					userId: null,
					serverNameFor: names,
				})
			).ok
		).toBe(true);
		expect((await getContract(db, G, 1))!.status).toBe('declined');
		expect(sent.some((m) => m[1] === OWNER && String(m[2]).includes('declined'))).toBe(true);
		expect((await sign(ctx, tokenFrom(r.links, 1), { values: {} })).ok).toBe(false);
	});

	it('voiding closes it once, messages signers who were told, and stops the links', async () => {
		const { ctx, db, sent } = world();
		const c = await draft(ctx);
		const r: any = await sendContract(ctx, c, OWNER);
		const sentContract = (await getContract(db, G, c.id))!;
		expect(await voidContract(ctx, sentContract, 'changed my mind', OWNER)).toBe(true);
		expect(await voidContract(ctx, sentContract, 'again', OWNER)).toBe(false);
		expect(sent.some((m) => m[1] === JO && String(m[2]).includes('withdrawn'))).toBe(true);
		expect(((await openLink(ctx, tokenFrom(r.links, 0), null, names)) as any).problem).toBe(
			'closed'
		);
	});

	it('the sweep expires an old contract once, and a link opened late finds it expired', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx, { expiryDays: 1 });
		const r: any = await sendContract(ctx, c, OWNER);
		const late = Math.floor(Date.now() / 1000) + 2 * 86400;
		expect(await sweepContracts(ctx, late)).toMatchObject({ expired: 1 });
		expect(await sweepContracts(ctx, late)).toMatchObject({ expired: 0 });
		expect((await getContract(db, G, c.id))!.status).toBe('expired');
		expect(((await openLink(ctx, tokenFrom(r.links, 0), null, names)) as any).problem).toBe(
			'closed'
		);
	});

	it('the sweep reminds a Discord signer after the quiet period, with a new link, up to the cap', async () => {
		const { ctx, db, sent } = world();
		const c = await draft(ctx, {
			reminderDays: 2,
			signers: [{ name: 'Jo', discordUserId: JO }],
			fields: [],
		});
		const r: any = await sendContract(ctx, c, OWNER);
		const t0 = Math.floor(Date.now() / 1000);
		expect(await sweepContracts(ctx, t0 + 86400)).toMatchObject({ reminded: 0 });
		expect(await sweepContracts(ctx, t0 + 2 * 86400 + 1)).toMatchObject({ reminded: 1 });
		const reminder = sent.filter((m) => m[1] === JO).pop()![2] as string;
		expect(reminder).toContain('Reminder');
		const newToken = /contract\/([A-Za-z0-9_-]{43})/.exec(reminder)![1];
		// both the link first sent and the reminder's link open the contract
		expect((await openLink(ctx, tokenFrom(r.links, 0), null, names)).ok).toBe(true);
		expect((await openLink(ctx, newToken, null, names)).ok).toBe(true);
		for (let d = 4; d < 20; d += 2) await sweepContracts(ctx, t0 + d * 86400 + 5);
		expect((await listSigners(db, c.id))[0].reminders).toBe(3);
	});
});

describe('links', () => {
	it('a replaced link kills every older one; a resend keeps the one already sent', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx);
		const r: any = await sendContract(ctx, c, OWNER);
		const live = (await getContract(db, G, c.id))!;
		const old = tokenFrom(r.links, 0);
		const fresh = (await newLink(ctx, live, (await listSigners(db, c.id))[0].id, OWNER))!;
		expect(((await openLink(ctx, old, null, names)) as any).problem).toBe('notFound');
		expect((await openLink(ctx, fresh.split('/').pop()!, null, names)).ok).toBe(true);
		const signerId = (await listSigners(db, c.id))[0].id;
		expect(await resend(ctx, live, signerId, OWNER)).toBe(true);
		expect((await openLink(ctx, fresh.split('/').pop()!, null, names)).ok).toBe(true);
	});
});

describe('the rest', () => {
	it('lists, filters and counts, and treats a search with wildcards as plain text', async () => {
		const { ctx, db } = world();
		await draft(ctx, { title: '100% NDA' });
		const b = await draft(ctx, { title: 'Other' });
		await sendContract(ctx, b, OWNER);
		expect((await listContracts(db, G)).length).toBe(2);
		expect((await listContracts(db, G, { status: 'sent' })).map((c) => c.title)).toEqual([
			'Other',
		]);
		expect((await listContracts(db, G, { q: '100%' })).map((c) => c.title)).toEqual([
			'100% NDA',
		]);
		expect((await listContracts(db, G, { q: '%' })).map((c) => c.title)).toEqual(['100% NDA']);
		expect((await listContracts(db, G, { q: 'sam' })).length).toBe(2);
		expect(await statusCounts(db, G)).toEqual({ draft: 1, sent: 1 });
		expect(await listContracts(db, '1'.repeat(18))).toEqual([]);
	});

	it('duplicates as a draft, and a template keeps the roles and fields, not the people', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx);
		const copy: any = await duplicate(ctx, c, OWNER);
		const dup = (await getContract(db, G, copy.id))!;
		expect(dup).toMatchObject({ status: 'draft', title: 'NDA (copy)' });
		expect(await listFields(db, dup.id)).toHaveLength(1);
		const id = await saveTemplate(
			db,
			G,
			'Guest NDA',
			contractToInput(c, await listSigners(db, c.id), await listFields(db, c.id)),
			OWNER
		);
		const t = (await getTemplate(db, G, id))!;
		expect(t.input.signers.map((s) => s.discordUserId)).toEqual([null, null]);
		expect(t.input.signers.map((s) => s.roleLabel)).toEqual(['Guest', 'Host']);
		expect(t.input.fields).toHaveLength(1);
	});

	it('finds a signature by its hash, and makes a certificate for both audiences', async () => {
		const { ctx, db } = world();
		const r: any = await sendContract(ctx, await draft(ctx), OWNER);
		await sign(ctx, tokenFrom(r.links, 0));
		const jo = (await listSigners(db, 1))[0];
		const found = await findContractSignaturesByHash(db, jo.renderedHash!);
		expect(found).toMatchObject([{ title: 'NDA', contractId: 1 }]);
		expect(await findContractSignaturesByHash(db, 'f'.repeat(64))).toEqual([]);
		expect(await findContractSignaturesByHash(db, 'nope')).toEqual([]);
		const parts = {
			contract: (await getContract(db, G, 1))!,
			serverName: 'Show',
			signers: await listSigners(db, 1),
			fields: await listFields(db, 1),
			events: await listEvents(db, 1),
		};
		const owner = new TextDecoder('latin1').decode(
			contractCertificate({ ...parts, audience: 'owner' })
		);
		const signer = new TextDecoder('latin1').decode(
			contractCertificate({ ...parts, audience: 'signer' })
		);
		expect(owner.startsWith('%PDF-1.4')).toBe(true);
		expect(signer.length).toBeLessThan(owner.length);
	});
});

describe('review fixes', () => {
	it('the link first sent keeps working through several reminders', async () => {
		const { ctx } = world();
		const c = await draft(ctx, {
			reminderDays: 1,
			signers: [{ name: 'Jo', discordUserId: JO }],
			fields: [],
		});
		const r: any = await sendContract(ctx, c, OWNER);
		const t0 = Math.floor(Date.now() / 1000);
		for (let d = 1; d <= 3; d++) await sweepContracts(ctx, t0 + d * 86400 + d);
		expect((await openLink(ctx, tokenFrom(r.links, 0), null, names)).ok).toBe(true);
	});

	it('a contract voided before the write cannot be signed', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx, { signers: [{ name: 'Jo' }], fields: [] });
		await sendContract(ctx, c, OWNER);
		await voidContract(ctx, (await getContract(db, G, c.id))!, '', OWNER);
		const s = (await listSigners(db, c.id))[0];
		const { recordSigned } = await import('../lib/db/contracts.js');
		expect(
			await recordSigned(db, s.id, 1, {
				signedName: 'x',
				values: {},
				renderedText: 't',
				renderedHash: 'h',
				econsent: 'checkbox',
				ip: null,
				userAgent: null,
				loginUserId: null,
			})
		).toBe(false);
	});

	it('the sweep is not starved by contracts with nothing due', async () => {
		const { ctx, db } = world();
		for (let i = 0; i < 105; i++)
			await sendContract(
				ctx,
				await draft(ctx, { signers: [{ name: 'A' }], fields: [] }),
				OWNER
			);
		const due = await draft(ctx, {
			reminderDays: 1,
			signers: [{ name: 'Jo', discordUserId: JO }],
			fields: [],
		});
		await sendContract(ctx, due, OWNER);
		const { sweepCandidates } = await import('../lib/db/contracts.js');
		const found = await sweepCandidates(db, Math.floor(Date.now() / 1000) + 2 * 86400);
		expect(found.map((x) => x.id)).toEqual([due.id]);
	});

	it('a contract’s text hash verifies', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx);
		await sendContract(ctx, c, OWNER);
		const hash = (await getContract(db, G, c.id))!.bodyHash!;
		expect(await findContractSignaturesByHash(db, hash)).toMatchObject([{ title: 'NDA' }]);
	});

	it('the date in the text stays the sent date', async () => {
		const { ctx, db } = world();
		const c = await draft(ctx, { body: 'On {date}.', signers: [{ name: 'Jo' }], fields: [] });
		const r: any = await sendContract(ctx, c, OWNER);
		const opened: any = await openLink(ctx, tokenFrom(r.links, 0), null, names);
		const sentAt = (await getContract(db, G, c.id))!.sentAt!;
		expect(opened.text).toBe(`On ${new Date(sentAt * 1000).toISOString().slice(0, 10)}.`);
	});
});
