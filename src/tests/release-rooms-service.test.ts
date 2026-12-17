import { describe, expect, it } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import {
	addVersion,
	createRelease,
	getRelease,
	getSettings,
	listAdmissions,
	liveSession,
	saveSettings,
	setRooms,
	getAdmission,
} from '../lib/db/releases.js';
import { createAgent } from '../lib/db/recorder.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import {
	admitGuest,
	applyGate,
	beginSession,
	checkMember,
	declineGuest,
	finishSession,
	revokeFor,
	roster,
	signRelease,
	sweepGuild,
	type Ctx,
} from '../lib/server/release-service.js';

const G = '900000000000000001';
const HOST = '111111111111111111';
const GUEST = '222222222222222222';
const MAIN = '555555555555555555';
const GREEN = '666666666666666666';
const SCREEN = '777777777777777777';

const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };
const MIGS = [
	'migrations/0041_live_voice_states.sql',
	'migrations/0127_release_rooms.sql',
	'migrations/0130_release_signature_evidence.sql',
];

function fakeRest(memberRoles: Record<string, string[]> = {}) {
	const calls: any[] = [];
	let nextRole = 800000000000000001n;
	const overwrites: Record<string, any[]> = {};
	const rest: any = {
		calls,
		overwrites,
		guilds: { fetch: async () => ({ owner_id: '999999999999999999', roles: [] }) },
		roles: {
			create: async (_g: string, body: any) => {
				calls.push(['role.create', body.name]);
				return { id: String(nextRole++) };
			},
		},
		members: {
			fetch: async (_g: string, u: string) => ({ roles: memberRoles[u] ?? [] }),
			addRole: async (_g: string, u: string, r: string) => {
				calls.push(['addRole', u, r]);
				(memberRoles[u] ??= []).push(r);
			},
			removeRole: async (_g: string, u: string, r: string) => {
				calls.push(['removeRole', u, r]);
				memberRoles[u] = (memberRoles[u] ?? []).filter((x) => x !== r);
			},
			setVoiceChannel: async (_g: string, u: string, c: string | null) =>
				calls.push(['voice', u, c]),
		},
		channels: {
			fetch: async (id: string) => ({ id, permission_overwrites: overwrites[id] ?? [] }),
			permissions: (id: string) => ({
				set: async (oid: string, p: any, _r?: string) => {
					overwrites[id] = [
						...(overwrites[id] ?? []).filter((o) => o.id !== oid),
						{ id: oid, ...p },
					];
				},
				delete: async (oid: string) => {
					overwrites[id] = (overwrites[id] ?? []).filter((o) => o.id !== oid);
				},
			}),
			send: async (c: string, p: any) => {
				calls.push(['send', c, p.content ?? '']);
				return { id: '1' };
			},
			editMessage: async () => ({}),
			setVoiceStatus: async (c: string, s: string) => calls.push(['status', c, s]),
		},
		users: { dm: async (u: string, p: any) => calls.push(['dm', u, p.content]) },
	};
	return rest;
}

async function setup(
	over: any = {},
	rooms: any[] = [{ channelId: MAIN, kind: 'main' }],
	roles: Record<string, string[]> = {}
) {
	const db = d1(MIGS, CUT);
	await saveSettings(db, {
		...(await getSettings(db, G)),
		enabled: true,
		hostRoleIds: ['700000000000000001'],
		hostChannelId: '444444444444444444',
	});
	const parsed: any = checkRelease({ ...DEFAULT_RELEASE, name: 'Guest release', ...over });
	if (!parsed.ok) throw new Error(parsed.errors.join());
	const made: any = await createRelease(db, G, parsed.value, HOST);
	let release = (await getRelease(db, G, made.id))!;
	await addVersion(
		db,
		release,
		{ text: 'Terms of the show, the first text.', clauses: [] },
		HOST
	);
	await setRooms(db, release, rooms);
	const rest = fakeRest({ [HOST]: ['700000000000000001'], ...roles });
	const ctx: Ctx = { db, rest, origin: 'https://example.test' };
	release = await applyGate(ctx, release);
	return { db, rest, ctx, release };
}

const seat = (db: any, user: string, channel: string) =>
	db
		.prepare(
			`INSERT OR REPLACE INTO live_voice_states (guild_id, user_id, channel_id, updated_at) VALUES (?, ?, ?, 1)`
		)
		.bind(G, user, channel)
		.run();

describe('release gate on Discord', () => {
	it('closes the room to everyone and opens it to the signed role and hosts', async () => {
		const { rest, release } = await setup();
		const main = rest.overwrites[MAIN];
		const everyone = main.find((o: any) => o.id === G);
		expect(BigInt(everyone.deny) & (1n << 20n)).toBeTruthy();
		expect(release.signedRoleId).toBeTruthy();
		expect(
			BigInt(main.find((o: any) => o.id === release.signedRoleId).allow) & (1n << 20n)
		).toBeTruthy();
		expect(main.some((o: any) => o.id === '700000000000000001')).toBe(true);
	});

	it('keeps other permission bits on the channel', async () => {
		const db = d1(MIGS, CUT);
		const rest = fakeRest();
		rest.overwrites[MAIN] = [
			{ id: G, type: 0, allow: String(1n << 11n), deny: String(1n << 12n) },
		];
		await saveSettings(db, { ...(await getSettings(db, G)), enabled: true });
		const parsed: any = checkRelease({ ...DEFAULT_RELEASE, name: 'R' });
		const made: any = await createRelease(db, G, parsed.value, HOST);
		const release = (await getRelease(db, G, made.id))!;
		await setRooms(db, release, [{ channelId: MAIN, kind: 'main' }]);
		await applyGate({ db, rest, origin: 'x' }, release);
		const e = rest.overwrites[MAIN].find((o: any) => o.id === G);
		expect(BigInt(e.allow) & (1n << 11n)).toBeTruthy();
		expect(BigInt(e.deny) & (1n << 12n)).toBeTruthy();
		expect(BigInt(e.deny) & (1n << 20n)).toBeTruthy();
	});
});

describe('joining a gated room', () => {
	it('turns away an unsigned guest, with a disconnect and a DM', async () => {
		const { ctx, rest } = await setup();
		const r = await checkMember(ctx, G, GUEST, MAIN, null, true);
		expect(r.allowed).toBe(false);
		expect(r.verdict).toBe('needs_signature');
		expect(rest.calls).toContainEqual(['voice', GUEST, null]);
		expect(rest.calls.some((c: any[]) => c[0] === 'dm' && c[1] === GUEST)).toBe(true);
	});

	it('lets a host in unsigned, and a signed guest in', async () => {
		const { ctx, release } = await setup();
		expect((await checkMember(ctx, G, HOST, MAIN, null, true)).allowed).toBe(true);
		const s = await signRelease(ctx, release, GUEST, [], {}, 'discord');
		expect(s.ok).toBe(true);
		expect((await checkMember(ctx, G, GUEST, MAIN, null, true)).allowed).toBe(true);
	});

	it('does not touch channels that are not gated', async () => {
		const { ctx } = await setup();
		const r = await checkMember(ctx, G, GUEST, '123123123123123123', null, true);
		expect(r.allowed).toBe(true);
		expect(r.verdict).toBe('not_gated');
		expect(r.gatedChannelIds).toEqual([MAIN]);
	});

	it('does nothing at all while Release Rooms is off', async () => {
		const { ctx, db } = await setup();
		await saveSettings(db, { ...(await getSettings(db, G)), enabled: false });
		expect((await checkMember(ctx, G, GUEST, MAIN, null, true)).allowed).toBe(true);
	});

	it('shuts when the member cannot be read', async () => {
		const { ctx, rest } = await setup();
		rest.members.fetch = async () => {
			throw Object.assign(new Error('gone'), { status: 404 });
		};
		expect((await checkMember(ctx, G, GUEST, MAIN, null, true)).allowed).toBe(false);
	});

	it('rejects an old form after the text changed', async () => {
		const { ctx, db, release } = await setup();
		const first = await db
			.prepare('SELECT id FROM release_versions WHERE release_id = ?')
			.bind(release.id)
			.first();
		await addVersion(
			db,
			release,
			{ text: 'Brand new terms for the show, second text.', clauses: [] },
			HOST
		);
		const r = await signRelease(ctx, release, GUEST, [], {}, 'discord', Number(first.id));
		expect(r.ok).toBe(false);
	});

	it('validates answers: a typed name release needs the name', async () => {
		const { ctx, release } = await setup({ signMethod: 'typed_name' });
		expect((await signRelease(ctx, release, GUEST, [], {}, 'discord')).ok).toBe(false);
		expect(
			(await signRelease(ctx, release, GUEST, [], { name: 'Ada Lovelace' }, 'discord')).ok
		).toBe(true);
	});
});

describe('revoking', () => {
	it('removes the roles and the guest from the call', async () => {
		const { ctx, release, rest, db } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		await seat(db, GUEST, MAIN);
		expect(
			await revokeFor(ctx, (await getRelease(db, G, release.id))!, GUEST, HOST, 'asked')
		).toBe(true);
		expect(rest.calls.some((c: any[]) => c[0] === 'removeRole' && c[1] === GUEST)).toBe(true);
		expect(rest.calls).toContainEqual(['voice', GUEST, null]);
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).allowed).toBe(false);
	});

	it('the sweep removes someone whose signature lapsed while they sat in the room', async () => {
		const { ctx, release, db, rest } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		await seat(db, GUEST, MAIN);
		await db
			.prepare(`UPDATE release_signatures SET status = 'revoked' WHERE user_id = ?`)
			.bind(GUEST)
			.run();
		const out = await sweepGuild(ctx, G);
		expect(out).toEqual({ checked: 1, removed: 1 });
		expect(rest.calls).toContainEqual(['voice', GUEST, null]);
	});
});

describe('green room and screening', () => {
	const rooms = [
		{ channelId: SCREEN, kind: 'screening' },
		{ channelId: GREEN, kind: 'green' },
		{ channelId: MAIN, kind: 'main' },
	];

	it('queues a guest, then moves them on as hosts decide', async () => {
		const { ctx, release, db, rest } = await setup({}, rooms);
		expect(release.approvedRoleId && release.admittedRoleId).toBeTruthy();
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		const first = await checkMember(ctx, G, GUEST, SCREEN, null, true);
		expect(first.allowed).toBe(true);
		expect((await listAdmissions(db, release.id, 0, 'waiting')).map((a) => a.userId)).toEqual([
			GUEST,
		]);
		expect(
			rest.calls.some((c: any[]) => c[0] === 'send' && String(c[2]).includes('is waiting'))
		).toBe(true);
		// Not yet cleared for the green room or the main room.
		expect((await checkMember(ctx, G, GUEST, GREEN, null, false)).allowed).toBe(false);
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).allowed).toBe(false);
		await seat(db, GUEST, SCREEN);
		await admitGuest(ctx, release, GUEST, HOST);
		expect(rest.calls).toContainEqual(['voice', GUEST, MAIN]);
		expect((await getAdmission(db, release.id, 0, GUEST))!.status).toBe('admitted');
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).allowed).toBe(true);
	});

	it('turns a declined guest away', async () => {
		const { ctx, release, db } = await setup({}, rooms);
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		await checkMember(ctx, G, GUEST, SCREEN, null, true);
		await declineGuest(ctx, release, GUEST, HOST, 'full');
		const r = await checkMember(ctx, G, GUEST, SCREEN, null, false);
		expect(r.allowed).toBe(false);
		expect(r.verdict).toBe('declined');
		expect((await getAdmission(db, release.id, 0, GUEST))!.reason).toBe('full');
	});
});

describe('retention', () => {
	it('the sweep deletes old revoked signatures once a retention period is set', async () => {
		const { ctx, release, db } = await setup();
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		await revokeFor(ctx, (await getRelease(db, G, release.id))!, GUEST, HOST, null);
		await db.prepare('UPDATE release_signatures SET revoked_at = 1, signed_at = 1').run();
		await sweepGuild(ctx, G);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM release_signatures').first()).n).toBe(
			1
		);
		await saveSettings(db, { ...(await getSettings(db, G)), retentionDays: 30 });
		await sweepGuild(ctx, G);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM release_signatures').first()).n).toBe(
			0
		);
	});
});

describe('sessions and recording', () => {
	it('keeps the main room shut until a session is live, and ends it cleanly', async () => {
		const { ctx, release, db } = await setup({ sessionRequired: true });
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).verdict).toBe(
			'session_not_live'
		);
		const s = await beginSession(ctx, release, HOST, 'Episode 1');
		expect(s.ok).toBe(true);
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).allowed).toBe(true);
		expect((await finishSession(ctx, release, HOST)).ok).toBe(true);
		expect(await liveSession(db, release.id)).toBeNull();
		expect((await checkMember(ctx, G, GUEST, MAIN, null, false)).allowed).toBe(false);
	});

	it('queues a recording job only when the release covers recording and an agent exists', async () => {
		const { ctx, release, db, rest } = await setup({
			coversRecording: true,
			recordMode: 'per_session',
		});
		const none = await beginSession(ctx, release, HOST, 'No agent');
		expect((none as any).recording).toBe(false);
		expect((none as any).note).toMatch(/no agent/);
		await finishSession(ctx, release, HOST);
		const agent: any = await createAgent(db, G, 'Studio', HOST);
		await db
			.prepare('UPDATE releases SET record_agent_id = ? WHERE id = ?')
			.bind(agent.agent.id, release.id)
			.run();
		const withAgent = (await getRelease(db, G, release.id))!;
		const s = await beginSession(ctx, withAgent, HOST, 'Episode 2');
		expect((s as any).recording).toBe(true);
		const job = await db.prepare('SELECT * FROM recorder_jobs').first();
		expect(job.type).toBe('start');
		expect(JSON.parse(job.payload).channel_id).toBe(MAIN);
		expect(
			rest.calls.some((c: any[]) => c[0] === 'send' && String(c[2]).includes('recorded'))
		).toBe(true);
	});

	it('the roster holds only people whose signature counts, and nobody when recording is not covered', async () => {
		const { ctx, release, db } = await setup({
			coversRecording: true,
			recordMode: 'per_session',
		});
		await signRelease(ctx, release, GUEST, [], {}, 'discord');
		expect(await roster(ctx, release)).toEqual([GUEST]);
		await db.prepare(`UPDATE release_signatures SET status = 'revoked'`).run();
		expect(await roster(ctx, release)).toEqual([]);
		expect(await roster(ctx, { ...release, coversRecording: false })).toEqual([]);
	});
});
