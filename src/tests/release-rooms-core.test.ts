import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	DEFAULT_RELEASE,
	checkAnswers,
	checkRelease,
	checkVersionText,
	excerpt,
	expiryFor,
	fillVariables,
	hashText,
	maySign,
	mustSign,
	signedContent,
	type Release,
} from '../lib/releases/engine.js';
import {
	decideAccess,
	signatureCounts,
	type AccessInput,
	type StageStatus,
} from '../lib/server/release-gate.js';

const rel = (over: Partial<Release> = {}): Release =>
	({
		id: 1,
		guildId: '900000000000000001',
		...DEFAULT_RELEASE,
		name: 'Guest release',
		signedRoleId: null,
		approvedRoleId: null,
		admittedRoleId: null,
		panelChannelId: null,
		panelMessageId: null,
		...over,
	}) as Release;

const input = (over: Partial<AccessInput> = {}): AccessInput => ({
	featureOn: true,
	release: rel(),
	exempt: false,
	memberRoleIds: [],
	signed: true,
	kind: 'main',
	screeningOn: false,
	greenOn: false,
	sessionLive: false,
	status: 'none',
	...over,
});

describe('release form checks', () => {
	it('needs a name, and clamps numbers', () => {
		expect(checkRelease({ name: '  ' }).ok).toBe(false);
		const r: any = checkRelease({ name: 'Guest', minAge: 500, fields: [{ key: 'over18' }] });
		expect(r.ok).toBe(true);
		expect(r.value.minAge).toBe(99);
	});

	it('refuses a minimum age without the age question', () => {
		const r: any = checkRelease({ name: 'x', minAge: 18 });
		expect(r.ok).toBe(false);
		expect(r.errors.join()).toMatch(/18 or older/);
	});

	it('refuses recording that the release does not cover', () => {
		const r: any = checkRelease({ name: 'x', recordMode: 'per_session' });
		expect(r.ok).toBe(false);
		expect(
			checkRelease({ name: 'x', recordMode: 'per_session', coversRecording: true }).ok
		).toBe(true);
	});

	it('makes ticking clauses available on the web', () => {
		const r: any = checkRelease({ name: 'x', signMethod: 'clauses', signWhere: 'discord' });
		expect(r.value.signWhere).toBe('both');
	});

	it('needs roles when a role rule is chosen', () => {
		expect(checkRelease({ name: 'x', mustMode: 'only_roles' }).ok).toBe(false);
		expect(
			checkRelease({ name: 'x', mustMode: 'only_roles', mustRoleIds: ['123456789012345678'] })
				.ok
		).toBe(true);
	});

	it('drops fields and roles that are not real', () => {
		const r: any = checkRelease({
			name: 'x',
			fields: [{ key: 'email' }, { key: 'ssn' }, { key: 'email' }],
			mayMode: 'only_roles',
			mayRoleIds: ['nope', '123456789012345678'],
		});
		expect(r.value.fields).toEqual([{ key: 'email', required: true }]);
		expect(r.value.mayRoleIds).toEqual(['123456789012345678']);
	});

	it('checks the release text', () => {
		expect(checkVersionText({ text: 'short' }).ok).toBe(false);
		const r: any = checkVersionText({ text: 'x'.repeat(40), clauses: 'one\n\n two \nthree' });
		expect(r.value.clauses).toEqual(['one', 'two', 'three']);
	});
});

describe('signing', () => {
	it('hashes the text and its clauses together', async () => {
		const a = await hashText(signedContent('Terms of the show.', ['I agree']));
		const b = await hashText(signedContent('Terms of the show.', ['I agree.']));
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(a).not.toBe(b);
	});

	it('needs a typed name, every clause and the required answers', () => {
		const typed = rel({ signMethod: 'typed_name', fields: [{ key: 'email', required: true }] });
		expect(checkAnswers(typed, 0, { name: 'A' }).ok).toBe(false);
		expect(checkAnswers(typed, 0, { name: 'Ada Lovelace' }).ok).toBe(false);
		expect(
			checkAnswers(typed, 0, { name: 'Ada Lovelace', fields: { email: 'ada@example.com' } })
				.ok
		).toBe(true);
		const clauses = rel({ signMethod: 'clauses' });
		expect(checkAnswers(clauses, 3, { ticks: [0, 1] }).ok).toBe(false);
		expect(checkAnswers(clauses, 3, { ticks: [0, 1, 2] }).ok).toBe(true);
	});

	it('turns away someone under the minimum age', () => {
		const r = rel({ minAge: 18, fields: [{ key: 'over18', required: true }] });
		expect(checkAnswers(r, 0, { fields: { over18: 'no' } }).ok).toBe(false);
		expect(checkAnswers(r, 0, { fields: { over18: 'Yes' } }).ok).toBe(true);
	});

	it('works out expiry', () => {
		expect(expiryFor({ expiryMode: 'never', expiryDays: null, expiryDate: null }, 1000)).toBe(
			0
		);
		expect(expiryFor({ expiryMode: 'days', expiryDays: 2, expiryDate: null }, 1000)).toBe(
			1000 + 172800
		);
		expect(
			expiryFor({ expiryMode: 'date', expiryDays: null, expiryDate: '2030-01-01' }, 1000)
		).toBe(Date.parse('2030-01-01T23:59:59Z') / 1000);
	});

	it('applies who must and who may sign', () => {
		expect(mustSign({ mustMode: 'everyone', mustRoleIds: [] }, [])).toBe(true);
		expect(mustSign({ mustMode: 'only_roles', mustRoleIds: ['a'] }, ['a'])).toBe(true);
		expect(mustSign({ mustMode: 'only_roles', mustRoleIds: ['a'] }, ['b'])).toBe(false);
		expect(mustSign({ mustMode: 'except_roles', mustRoleIds: ['a'] }, ['a'])).toBe(false);
		expect(maySign({ mayMode: 'invited', mayRoleIds: [] }, [], false)).toEqual({
			ok: false,
			reason: 'invite',
		});
		expect(maySign({ mayMode: 'invited', mayRoleIds: [] }, [], true)).toEqual({ ok: true });
		expect(maySign({ mayMode: 'only_roles', mayRoleIds: ['a'] }, ['b'], false).ok).toBe(false);
	});

	it('fills variables and leaves unknown ones', () => {
		expect(
			fillVariables('{server.name} on {date} {nope.x}', {
				'server.name': 'Show',
				date: 'Mon',
			})
		).toBe('Show on Mon {nope.x}');
	});

	it('cuts a long text at a paragraph', () => {
		const text = ('Paragraph one is here.\n\n' + 'word '.repeat(600)).trim();
		const e = excerpt(text, 400);
		expect(e.cut).toBe(true);
		expect(e.shown.length).toBeLessThanOrEqual(404);
	});
});

describe('signature validity', () => {
	const sig = { status: 'active' as const, expiresAt: 0, version: 1, signedAt: 1000 };
	it('counts a fresh current signature', () => {
		expect(signatureCounts(sig, rel(), 1, null, 2000)).toBe(true);
	});
	it('does not count a revoked, expired, outdated or lapsed one', () => {
		expect(signatureCounts({ ...sig, status: 'revoked' }, rel(), 1, null, 2000)).toBe(false);
		expect(signatureCounts({ ...sig, expiresAt: 1500 }, rel(), 1, null, 2000)).toBe(false);
		expect(signatureCounts(sig, rel(), 2, null, 2000)).toBe(false);
		expect(
			signatureCounts(
				sig,
				rel({ resignMode: 'period', resignPeriodDays: 1 }),
				2,
				null,
				1000 + 86400
			)
		).toBe(false);
	});
	it('lets an old version count when the release re-signs by period', () => {
		expect(
			signatureCounts(sig, rel({ resignMode: 'period', resignPeriodDays: 30 }), 2, null, 2000)
		).toBe(true);
	});
	it('wants a signature made since the live session began', () => {
		const r = rel({ resignMode: 'session' });
		expect(signatureCounts(sig, r, 1, 1500, 2000)).toBe(false);
		expect(signatureCounts({ ...sig, signedAt: 1600 }, r, 1, 1500, 2000)).toBe(true);
		expect(signatureCounts(sig, r, 1, null, 2000)).toBe(true);
	});
});

describe('who may be in a room', () => {
	it('lets anyone through when the feature is off or the release is off', () => {
		expect(decideAccess(input({ featureOn: false, signed: false }))).toBe('allowed');
		expect(decideAccess(input({ release: rel({ enabled: false }), signed: false }))).toBe(
			'allowed'
		);
	});
	it('stops an unsigned member, but not a host or someone outside the rule', () => {
		expect(decideAccess(input({ signed: false }))).toBe('needs_signature');
		expect(decideAccess(input({ signed: false, exempt: true }))).toBe('allowed');
		expect(
			decideAccess(
				input({
					signed: false,
					release: rel({ mustMode: 'only_roles', mustRoleIds: ['x'] }),
				})
			)
		).toBe('allowed');
	});
	it('runs the screening, green and main rooms in order', () => {
		const both = { screeningOn: true, greenOn: true };
		expect(decideAccess(input({ ...both, kind: 'screening' }))).toBe('allowed');
		expect(decideAccess(input({ ...both, kind: 'green', status: 'waiting' }))).toBe(
			'needs_approval'
		);
		expect(decideAccess(input({ ...both, kind: 'green', status: 'approved' }))).toBe('allowed');
		expect(decideAccess(input({ ...both, kind: 'main', status: 'approved' }))).toBe(
			'needs_admission'
		);
		expect(decideAccess(input({ ...both, kind: 'main', status: 'admitted' }))).toBe('allowed');
	});
	it('lets a cleared guest walk in when admission is automatic', () => {
		expect(
			decideAccess(
				input({
					greenOn: true,
					release: rel({ admissionMode: 'auto' }),
					status: 'none',
					kind: 'main',
				})
			)
		).toBe('allowed');
	});
	it('keeps the main room shut until a session is live', () => {
		const r = rel({ sessionRequired: true });
		expect(decideAccess(input({ release: r }))).toBe('session_not_live');
		expect(decideAccess(input({ release: r, sessionLive: true }))).toBe('allowed');
	});
	it('turns away a declined guest', () => {
		expect(decideAccess(input({ status: 'declined', screeningOn: true }))).toBe('declined');
	});

	it('property: a member who has not signed is never allowed unless exempt or outside the rule', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('main', 'green', 'screening'),
				fc.constantFrom<StageStatus>('none', 'waiting', 'approved', 'admitted', 'declined'),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(kind, status, screeningOn, greenOn, live, auto, sessionRequired) => {
					const v = decideAccess(
						input({
							kind: kind as any,
							status,
							screeningOn,
							greenOn,
							sessionLive: live,
							signed: false,
							release: rel({
								admissionMode: auto ? 'auto' : 'manual',
								sessionRequired,
							}),
						})
					);
					expect(v).not.toBe('allowed');
				}
			)
		);
	});

	it('property: in the main room with manual admission and a waiting room, allowed means admitted', () => {
		fc.assert(
			fc.property(
				fc.constantFrom<StageStatus>('none', 'waiting', 'approved', 'admitted', 'declined'),
				fc.boolean(),
				fc.boolean(),
				(status, screeningOn, greenOn) => {
					fc.pre(screeningOn || greenOn);
					const v = decideAccess(input({ kind: 'main', status, screeningOn, greenOn }));
					if (v === 'allowed') expect(status).toBe('admitted');
				}
			)
		);
	});
});
