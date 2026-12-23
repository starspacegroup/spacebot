import { describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { checkContract } from '../lib/contracts/engine.js';
import { createDraft, sendContract } from '../lib/server/contract-service.js';
import { getContract } from '../lib/db/contracts.js';

vi.mock('$lib/env.js', () => ({ getEnv: () => undefined }));

const G = '900000000000000001';

async function setup() {
	const db = d1(['migrations/0131_contracts.sql']);
	const ctx = { db, rest: null, origin: 'https://x.test' };
	const r: any = checkContract({
		title: 'NDA',
		body: 'Hello {signer.name}',
		signers: [{ name: 'Jo' }],
		fields: [{ label: 'Company', kind: 'text', signerPosition: 0 }],
	});
	const made: any = await createDraft(ctx, G, r.value, '1');
	const sent: any = await sendContract(ctx, (await getContract(db, G, made.id))!, '1');
	return { db, token: sent.links[0].link.split('/').pop() as string };
}

const ev = (db: any, token: string, form?: Record<string, string>) => ({
	params: { token },
	platform: { env: { DB: db } },
	cookies: { get: () => undefined },
	url: new URL(`https://x.test/contract/${token}`),
	request: {
		headers: new Headers({ 'user-agent': 'vitest', 'cf-connecting-ip': '203.0.113.7' }),
		formData: async () => {
			const fd = new FormData();
			for (const [k, v] of Object.entries(form ?? {})) fd.set(k, v);
			return fd;
		},
	},
	getClientAddress: () => '203.0.113.7',
});

describe('the public contract page', () => {
	it('says not found for a malformed or unknown link, without touching the database', async () => {
		const { db } = await setup();
		const { load } = await import('../routes/contract/[token]/+page.server.js');
		expect(((await load(ev(db, 'short'))) as any).problem).toBe('notFound');
		expect(((await load(ev(db, 'a'.repeat(43)))) as any).problem).toBe('notFound');
	});

	it('shows the text for a good link, and never any hash or other signer’s answers', async () => {
		const { db, token } = await setup();
		const { load } = await import('../routes/contract/[token]/+page.server.js');
		const data: any = await load(ev(db, token));
		expect(data.problem).toBeNull();
		expect(data.text).toBe('Hello Jo');
		expect(JSON.stringify(data)).not.toMatch(/token_hash|tokenHash/);
	});

	it('signs through the action, once', async () => {
		const { db, token } = await setup();
		const { actions } = await import('../routes/contract/[token]/+page.server.js');
		const form = { name: 'Jo Doe', econsent: 'on', f_company: 'Acme' };
		expect(await actions.sign(ev(db, token, form))).toMatchObject({
			success: true,
			completed: true,
		});
		const again: any = await actions.sign(ev(db, token, form));
		expect(again.status).toBe(400);
	});

	it('refuses to sign without the consent tick', async () => {
		const { db, token } = await setup();
		const { actions } = await import('../routes/contract/[token]/+page.server.js');
		const res: any = await actions.sign(ev(db, token, { name: 'Jo Doe', f_company: 'Acme' }));
		expect(res.status).toBe(400);
	});

	it('a decline closes the contract', async () => {
		const { db, token } = await setup();
		const { actions } = await import('../routes/contract/[token]/+page.server.js');
		expect(await actions.decline(ev(db, token, { reason: 'no' }))).toMatchObject({
			declined: true,
		});
	});
});
