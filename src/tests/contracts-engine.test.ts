import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	LIMITS,
	TOKEN_SHAPE,
	checkContract,
	checkSubmission,
	fieldsFor,
	hashToken,
	mayNowSign,
	newToken,
	nextStatus,
	readyToSend,
	remindersDue,
	renderBody,
	type SignerState,
	type SignerStatus,
} from '../lib/contracts/engine.js';

const status = fc.constantFrom<SignerStatus>('pending', 'viewed', 'signed', 'declined');
const signers = fc
	.array(status, { minLength: 0, maxLength: 12 })
	.map((list): SignerState[] => list.map((s, i) => ({ id: i + 1, position: i, status: s })));

describe('signing order', () => {
	it('parallel: every signer who has not signed may sign', () => {
		fc.assert(
			fc.property(signers, (list) => {
				const may = mayNowSign('parallel', list);
				expect(new Set(may)).toEqual(
					new Set(
						list
							.filter((s) => s.status === 'pending' || s.status === 'viewed')
							.map((s) => s.id)
					)
				);
			})
		);
	});

	it('sequential: at most one signer, the earliest who has not signed, and nobody once someone declined', () => {
		fc.assert(
			fc.property(signers, (list) => {
				const may = mayNowSign('sequential', list);
				expect(may.length).toBeLessThanOrEqual(1);
				const open = list.filter((s) => s.status === 'pending' || s.status === 'viewed');
				if (list.some((s) => s.status === 'declined') || open.length === 0) {
					expect(may).toEqual([]);
				} else {
					expect(may).toEqual([Math.min(...open.map((s) => s.position)) + 1]);
				}
			})
		);
	});

	it('sequential: signing in order, each signer in turn is the only one allowed', () => {
		const list: SignerState[] = [0, 1, 2].map((i) => ({
			id: i + 1,
			position: i,
			status: 'pending',
		}));
		const seen: number[][] = [];
		for (const s of list) {
			seen.push(mayNowSign('sequential', list));
			s.status = 'signed';
		}
		expect(seen).toEqual([[1], [2], [3]]);
		expect(mayNowSign('sequential', list)).toEqual([]);
	});
});

describe('contract status', () => {
	const sent = { status: 'sent' as const, expiresAt: 1000 };

	it('completes only when everyone signed, and never with nobody to sign', () => {
		expect(nextStatus(sent, [{ status: 'signed' }, { status: 'signed' }], 10)).toBe(
			'completed'
		);
		expect(nextStatus(sent, [{ status: 'signed' }, { status: 'pending' }], 10)).toBe('sent');
		expect(nextStatus(sent, [], 10)).toBe('sent');
	});

	it('declined beats completed and expired; expired beats waiting; only a sent contract moves', () => {
		expect(nextStatus(sent, [{ status: 'declined' }, { status: 'signed' }], 5000)).toBe(
			'declined'
		);
		expect(nextStatus(sent, [{ status: 'pending' }], 5000)).toBe('expired');
		expect(nextStatus({ status: 'sent', expiresAt: null }, [{ status: 'pending' }], 9e12)).toBe(
			'sent'
		);
		fc.assert(
			fc.property(
				fc.constantFrom('draft', 'completed', 'declined', 'voided', 'expired'),
				signers,
				fc.integer(),
				(st, list, now) => {
					expect(nextStatus({ status: st as any, expiresAt: 1 }, list, now)).toBe(st);
				}
			)
		);
	});

	it('is stable: applying it twice changes nothing more', () => {
		fc.assert(
			fc.property(signers, fc.integer({ min: 0, max: 2000 }), (list, now) => {
				const once = nextStatus(sent, list, now);
				expect(nextStatus({ status: once, expiresAt: 1000 }, list, now)).toBe(once);
			})
		);
	});
});

describe('reminders', () => {
	const base = {
		id: 1,
		position: 0,
		status: 'pending' as const,
		notifiedAt: 0,
		lastRemindedAt: null,
		reminders: 0,
		canNotify: true,
	};

	it('are due after the quiet period, counted from the last reminder, up to three', () => {
		const day = 86400;
		expect(remindersDue('parallel', 2, [base], 2 * day - 1)).toEqual([]);
		expect(remindersDue('parallel', 2, [base], 2 * day)).toEqual([1]);
		expect(
			remindersDue(
				'parallel',
				2,
				[{ ...base, lastRemindedAt: 3 * day, reminders: 1 }],
				4 * day
			)
		).toEqual([]);
		expect(
			remindersDue(
				'parallel',
				2,
				[{ ...base, lastRemindedAt: 3 * day, reminders: 1 }],
				5 * day
			)
		).toEqual([1]);
		expect(
			remindersDue('parallel', 2, [{ ...base, reminders: LIMITS.maxReminders }], 99 * day)
		).toEqual([]);
	});

	it('skip people who cannot be messaged, who have signed, who are not up yet, and when off', () => {
		const day = 86400;
		expect(remindersDue('parallel', 0, [base], 99 * day)).toEqual([]);
		expect(remindersDue('parallel', 1, [{ ...base, canNotify: false }], 99 * day)).toEqual([]);
		expect(remindersDue('parallel', 1, [{ ...base, status: 'signed' }], 99 * day)).toEqual([]);
		const two = [base, { ...base, id: 2, position: 1 }];
		expect(remindersDue('sequential', 1, two, 99 * day)).toEqual([1]);
		expect(remindersDue('parallel', 1, [{ ...base, notifiedAt: null }], 99 * day)).toEqual([]);
	});
});

describe('secret links', () => {
	it('are 43 url-safe characters, never repeat, and are stored only as a hash', async () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const t = newToken();
			expect(t).toMatch(TOKEN_SHAPE);
			seen.add(t);
		}
		expect(seen.size).toBe(200);
		const t = newToken();
		const h = await hashToken(t);
		expect(h).toMatch(/^[0-9a-f]{64}$/);
		expect(h).not.toContain(t);
		expect(await hashToken(t)).toBe(h);
	});
});

describe('reading a contract', () => {
	const good = {
		title: ' NDA ',
		body: 'Terms for {signer.name}.',
		signers: [
			{ name: 'Jo', discordUserId: '300000000000000001', requireLogin: true },
			{ name: 'Sam' },
		],
		fields: [
			{ label: 'Company name', kind: 'text', signerPosition: 1 },
			{ label: 'Agree to terms', kind: 'checkbox' },
		],
	};

	it('trims, defaults and keeps the parts', () => {
		const r: any = checkContract(good);
		expect(r.ok).toBe(true);
		expect(r.value).toMatchObject({
			title: 'NDA',
			order: 'parallel',
			reminderDays: 0,
			expiryDays: null,
			captureNetwork: true,
		});
		expect(r.value.signers[0]).toMatchObject({ requireLogin: true });
		expect(r.value.signers[1]).toMatchObject({ discordUserId: null, requireLogin: false });
		expect(r.value.fields.map((f: any) => f.key)).toEqual(['company_name', 'agree_to_terms']);
	});

	it('refuses what cannot work, with a reason in words', () => {
		const bad = (over: any) =>
			(checkContract({ ...good, ...over }) as any).errors?.join(' ') ?? '';
		expect(bad({ title: '' })).toContain('title');
		expect(bad({ body: 'x'.repeat(LIMITS.bodyChars + 1) })).toContain('longer than');
		expect(bad({ expiryDays: 999 })).toContain('Expiry');
		expect(bad({ reminderDays: -1 })).toContain('Reminders');
		expect(bad({ signers: [{ name: '' }] })).toContain('needs a name');
		expect(bad({ signers: [{ name: 'A', discordUserId: '123' }] })).toContain('17 to 20');
		expect(
			bad({
				signers: [
					{ name: 'A', discordUserId: '300000000000000001' },
					{ name: 'B', discordUserId: '300000000000000001' },
				],
			})
		).toContain('twice');
		expect(bad({ fields: [{ label: 'Pick', kind: 'dropdown', options: ['one'] }] })).toContain(
			'two choices'
		);
		expect(bad({ fields: [{ label: 'Pick', kind: 'text', signerPosition: 7 }] })).toContain(
			'does not exist'
		);
		expect(
			bad({ signers: Array.from({ length: 21 }, (_, i) => ({ name: `s${i}` })) })
		).toContain('At most');
	});

	it('gives every field a unique key however labels collide', () => {
		fc.assert(
			fc.property(
				fc.array(fc.string({ maxLength: 20 }), { minLength: 1, maxLength: 15 }),
				(labels) => {
					const r: any = checkContract({
						...good,
						signers: [{ name: 'A' }],
						fields: labels.map((label) => ({
							label: label || 'x',
							kind: 'text',
							signerPosition: -1,
						})),
					});
					if (!r.ok) return;
					const keys = r.value.fields.map((f: any) => f.key);
					expect(new Set(keys).size).toBe(keys.length);
					for (const k of keys) expect(k).toMatch(/^[a-z0-9_]{1,32}$/);
				}
			)
		);
	});

	it('says what is missing before it can be sent', () => {
		expect(readyToSend({ title: 'T', body: '', signers: [] })).toHaveLength(2);
		expect(readyToSend({ title: 'T', body: 'x', signers: [{ name: 'A' } as any] })).toEqual([]);
		expect(
			readyToSend({
				title: 'T',
				body: 'x',
				signers: [{ name: 'A' } as any],
				fields: [{ signerPosition: 3, label: 'L' }],
			})
		).toHaveLength(1);
	});

	it('fills the tokens and leaves unknown ones as written', () => {
		const out = renderBody(
			'Hi {signer.name} ({signer.role}) at {server.name} on {date}: {contract.title} / {counterparty.name} / {nope}',
			{
				signerName: 'Jo',
				signerRole: 'Guest',
				serverName: 'Show',
				date: '2026-12-17',
				title: 'NDA',
				counterparty: 'Acme',
			}
		);
		expect(out).toBe('Hi Jo (Guest) at Show on 2026-12-17: NDA / Acme / {nope}');
	});

	it('picks a signer’s own fields and the shared ones', () => {
		const fs = [{ signerPosition: -1 }, { signerPosition: 0 }, { signerPosition: 1 }];
		expect(fieldsFor(fs, 1)).toEqual([{ signerPosition: -1 }, { signerPosition: 1 }]);
	});
});

describe('checking a signature', () => {
	const fields = [
		{ key: 'co', label: 'Company', kind: 'text' as const, required: true, options: [] },
		{ key: 'ok', label: 'I agree', kind: 'checkbox' as const, required: true, options: [] },
		{
			key: 'size',
			label: 'Size',
			kind: 'dropdown' as const,
			required: false,
			options: ['S', 'M'],
		},
		{ key: 'on', label: 'Start', kind: 'date' as const, required: false, options: [] },
		{ key: 'ini', label: 'Initials', kind: 'initials' as const, required: false, options: [] },
	];
	const good = { signedName: 'Jo Doe', consent: true, values: { co: 'Acme', ok: 'on' } };
	const errs = (over: any) =>
		((checkSubmission(fields, { ...good, ...over }) as any).errors ?? []).join(' ');

	it('accepts a full signature and records what each field said', () => {
		const r: any = checkSubmission(fields, {
			...good,
			values: { ...good.values, size: 'M', on: '2026-12-31', ini: 'JD' },
		});
		expect(r.ok).toBe(true);
		expect(r.value.values).toEqual({
			co: 'Acme',
			ok: 'yes',
			size: 'M',
			on: '2026-12-31',
			ini: 'JD',
		});
	});

	it('refuses a missing name, missing consent, an empty required field and an unticked required box', () => {
		expect(errs({ signedName: 'J' })).toContain('full name');
		expect(errs({ consent: false })).toContain('electronically');
		expect(errs({ values: { ok: 'on' } })).toContain('Company');
		expect(errs({ values: { co: 'x' } })).toContain('Tick');
	});

	it('refuses a dropdown value that is not a choice, and a bad date or initials', () => {
		expect(errs({ values: { ...good.values, size: 'XL' } })).toContain('one of the choices');
		for (const d of ['2026-02-30', '12/31/2026', 'soon'])
			expect(errs({ values: { ...good.values, on: d } })).toContain('date');
		expect(errs({ values: { ...good.values, ini: '123' } })).toContain('letters');
	});

	it('never keeps a value for a key that is not a field, and strips control characters', () => {
		const r: any = checkSubmission(fields, {
			...good,
			values: { ...good.values, evil: 'x', co: 'Ac\u0000me' },
		});
		expect(Object.keys(r.value.values)).not.toContain('evil');
		expect(r.value.values.co).toBe('Acme');
		fc.assert(
			fc.property(fc.string({ maxLength: 700 }), (v) => {
				const out: any = checkSubmission([fields[0]], {
					signedName: 'Jo Doe',
					consent: true,
					values: { co: v },
				});
				if (out.ok)
					expect(out.value.values.co.length).toBeLessThanOrEqual(LIMITS.valueChars);
			})
		);
	});
});
