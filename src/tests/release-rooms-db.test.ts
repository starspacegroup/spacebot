import { describe, expect, it } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import {
	activeSignature,
	addInvite,
	addSignature,
	addVersion,
	audit,
	clearAdmissions,
	createRelease,
	decideAdmission,
	deleteRelease,
	endSession,
	findGate,
	getAdmission,
	getRelease,
	getSettings,
	hasInvite,
	latestVersion,
	listAdmissions,
	listAudit,
	listGatedChannelIds,
	listReleases,
	listRooms,
	listSignatures,
	liveSession,
	markWaiting,
	pickRelease,
	pruneSignatures,
	revokeSignature,
	saveSettings,
	setReleaseRoles,
	setRooms,
	startSession,
	updateRelease,
} from '../lib/db/releases.js';
import {
	addArtifacts,
	addEvents,
	agentForToken,
	createAgent,
	enqueueJob,
	listArtifacts,
	listEvents,
	revokeAgent,
	setJobStatus,
	takeJobs,
} from '../lib/db/recorder.js';
import { DEFAULT_RELEASE, LIMITS, checkRelease } from '../lib/releases/engine.js';

const G = '900000000000000001';
const OTHER = '900000000000000002';
const ME = '111111111111111111';
const YOU = '222222222222222222';
const VC = '555555555555555555';
const VC2 = '666666666666666666';

const fresh = () =>
	d1(['migrations/0127_release_rooms.sql', 'migrations/0130_release_signature_evidence.sql'], {
		'migrations/0127_release_rooms.sql': '-- /release, OFF until',
	});

const input = (over: any = {}) => {
	const r: any = checkRelease({ ...DEFAULT_RELEASE, name: 'Guest release', ...over });
	if (!r.ok) throw new Error(r.errors.join());
	return r.value;
};
const make = async (db: any, over: any = {}) => {
	const r: any = await createRelease(db, G, input(over), ME);
	if (!r.ok) throw new Error(r.error);
	return (await getRelease(db, G, r.id))!;
};

describe('settings', () => {
	it('start switched off, and round-trip', async () => {
		const db = fresh();
		expect((await getSettings(db, G)).enabled).toBe(false);
		await saveSettings(db, {
			...(await getSettings(db, G)),
			enabled: true,
			hostRoleIds: [ME],
			retentionDays: 90,
		});
		const s = await getSettings(db, G);
		expect(s.enabled).toBe(true);
		expect(s.hostRoleIds).toEqual([ME]);
		expect(s.retentionDays).toBe(90);
		expect((await getSettings(db, OTHER)).enabled).toBe(false);
	});
});

describe('releases', () => {
	it('creates, updates and finds one, and refuses a duplicate name or too many', async () => {
		const db = fresh();
		const r = await make(db);
		expect(r.name).toBe('Guest release');
		expect(await createRelease(db, G, input(), ME)).toMatchObject({ ok: false });
		await updateRelease(
			db,
			G,
			r.id,
			input({ name: 'Guest release', signMethod: 'typed_name', fields: [{ key: 'email' }] })
		);
		const again = (await getRelease(db, G, r.id))!;
		expect(again.signMethod).toBe('typed_name');
		expect(again.fields).toEqual([{ key: 'email', required: true }]);
		for (let i = 1; i < LIMITS.releasesPerServer; i++)
			await createRelease(db, G, input({ name: `R${i}` }), ME);
		expect(await createRelease(db, G, input({ name: 'one more' }), ME)).toMatchObject({
			ok: false,
		});
		expect((await listReleases(db, G)).length).toBe(LIMITS.releasesPerServer);
		expect(await getRelease(db, OTHER, r.id)).toBeNull();
	});

	it('picks a release by name, or the only one', async () => {
		const db = fresh();
		const a = await make(db, { name: 'Alpha' });
		expect(pickRelease(await listReleases(db, G))).toEqual(a);
		await make(db, { name: 'Beta' });
		const all = await listReleases(db, G);
		expect(pickRelease(all)).toBe('many');
		expect((pickRelease(all, 'beta') as any).name).toBe('Beta');
		expect((pickRelease(all, 'alp') as any).name).toBe('Alpha');
		expect(pickRelease(all, 'nope')).toBeNull();
		expect(pickRelease([])).toBe('none');
	});

	it('keeps the roles the bot made', async () => {
		const db = fresh();
		const r = await make(db);
		await setReleaseRoles(db, r.id, { signed: '123456789012345678' });
		expect((await getRelease(db, G, r.id))!.signedRoleId).toBe('123456789012345678');
	});
});

describe('versions', () => {
	it('only add a version when the text changes, and keep the old ones', async () => {
		const db = fresh();
		const r = await make(db);
		const a = await addVersion(
			db,
			r,
			{ text: 'The terms of the show, version one.', clauses: [] },
			ME
		);
		expect(a.created).toBe(true);
		expect(a.version.version).toBe(1);
		expect(
			(
				await addVersion(
					db,
					r,
					{ text: 'The terms of the show, version one.', clauses: [] },
					ME
				)
			).created
		).toBe(false);
		const b = await addVersion(
			db,
			r,
			{ text: 'The terms of the show, version two.', clauses: ['I agree'] },
			ME
		);
		expect(b.version.version).toBe(2);
		expect((await latestVersion(db, r.id))!.version).toBe(2);
		expect((await a.version).textHash).not.toBe(b.version.textHash);
	});
});

describe('rooms', () => {
	it('gates channels, one release per channel, one screening and one green room', async () => {
		const db = fresh();
		const a = await make(db, { name: 'A' });
		const b = await make(db, { name: 'B' });
		expect(await setRooms(db, a, [{ channelId: VC, kind: 'main' }])).toEqual({ ok: true });
		expect(await setRooms(db, b, [{ channelId: VC, kind: 'main' }])).toMatchObject({
			ok: false,
		});
		expect(
			await setRooms(db, b, [
				{ channelId: VC2, kind: 'green' },
				{ channelId: '777777777777777777', kind: 'green' },
			])
		).toMatchObject({ ok: false });
		expect(await setRooms(db, b, [{ channelId: 'nope', kind: 'main' }])).toMatchObject({
			ok: false,
		});
		expect(await listRooms(db, a.id)).toEqual([{ channelId: VC, kind: 'main' }]);
		const gate = await findGate(db, G, VC);
		expect(gate?.release.id).toBe(a.id);
		expect(gate?.kind).toBe('main');
		expect(await findGate(db, G, VC2)).toBeNull();
		expect(await listGatedChannelIds(db, G)).toEqual([VC]);
		// Replacing the set frees a channel.
		await setRooms(db, a, []);
		expect(await setRooms(db, b, [{ channelId: VC, kind: 'main' }])).toEqual({ ok: true });
	});
});

describe('signatures', () => {
	it('supersede the earlier one, and can be revoked', async () => {
		const db = fresh();
		const r = await make(db);
		const v1 = (
			await addVersion(db, r, { text: 'Terms of the show, the first text.', clauses: [] }, ME)
		).version;
		const sign = (now: number, version = v1) =>
			addSignature(db, {
				release: r,
				userId: YOU,
				version,
				now,
				expiresAt: 0,
				method: 'click',
				source: 'discord',
				signedName: null,
				fieldValues: {},
			});
		await sign(1000);
		await sign(2000);
		expect((await activeSignature(db, r.id, YOU))!.signedAt).toBe(2000);
		expect((await listSignatures(db, r.id)).map((s) => s.status)).toEqual([
			'active',
			'superseded',
		]);
		expect(await revokeSignature(db, r.id, YOU, ME, 'asked', 3000)).toBe(true);
		expect(await activeSignature(db, r.id, YOU)).toBeNull();
		expect(await revokeSignature(db, r.id, YOU, ME, null, 3001)).toBe(false);
	});

	it('carry the answers and the text hash', async () => {
		const db = fresh();
		const r = await make(db);
		const v = (
			await addVersion(db, r, { text: 'Terms of the show, the first text.', clauses: [] }, ME)
		).version;
		await addSignature(db, {
			release: r,
			userId: YOU,
			version: v,
			now: 5,
			expiresAt: 9,
			method: 'typed_name',
			source: 'web',
			signedName: 'Ada Lovelace',
			fieldValues: { email: 'ada@example.com' },
		});
		const s = (await activeSignature(db, r.id, YOU))!;
		expect(s).toMatchObject({
			signedName: 'Ada Lovelace',
			textHash: v.textHash,
			source: 'web',
			expiresAt: 9,
		});
		expect(s.fieldValues.email).toBe('ada@example.com');
	});

	it('are pruned after the retention period', async () => {
		const db = fresh();
		const r = await make(db);
		const v = (
			await addVersion(db, r, { text: 'Terms of the show, the first text.', clauses: [] }, ME)
		).version;
		const base = {
			release: r,
			version: v,
			expiresAt: 0,
			method: 'click',
			source: 'discord' as const,
			signedName: null,
			fieldValues: {},
		};
		await addSignature(db, { ...base, userId: ME, now: 100 });
		await revokeSignature(db, r.id, ME, ME, null, 100);
		await addSignature(db, { ...base, userId: YOU, now: 100 });
		await pruneSignatures(db, G, 30, 100 + 31 * 86400);
		const left = await listSignatures(db, r.id);
		expect(left.map((s) => s.userId)).toEqual([YOU]);
	});
});

describe('invites, sessions and admissions', () => {
	it('records invites', async () => {
		const db = fresh();
		const r = await make(db);
		expect(await hasInvite(db, r.id, YOU)).toBe(false);
		await addInvite(db, r, YOU, ME, 1);
		expect(await hasInvite(db, r.id, YOU)).toBe(true);
	});

	it('runs one live session at a time', async () => {
		const db = fresh();
		const r = await make(db);
		const s = (await startSession(db, r, 'Episode 1', ME, true, 100))!;
		expect(s.record).toBe(true);
		expect(await startSession(db, r, 'again', ME, false, 101)).toBeNull();
		expect((await liveSession(db, r.id))!.id).toBe(s.id);
		await endSession(db, s.id, ME, 200);
		expect(await liveSession(db, r.id)).toBeNull();
		expect(await startSession(db, r, 'Episode 2', ME, false, 300)).not.toBeNull();
	});

	it('queues guests and keeps a decision', async () => {
		const db = fresh();
		const r = await make(db);
		const first = await markWaiting(db, r, 0, YOU, 10);
		expect(first.isNew).toBe(true);
		expect((await markWaiting(db, r, 0, YOU, 20)).isNew).toBe(false);
		await decideAdmission(db, r, 0, YOU, 'admitted', ME, null, 30);
		expect((await markWaiting(db, r, 0, YOU, 40)).admission.status).toBe('admitted');
		await decideAdmission(db, r, 0, ME, 'declined', ME, 'full', 31);
		expect((await getAdmission(db, r.id, 0, ME))!.reason).toBe('full');
		expect((await listAdmissions(db, r.id, 0, 'declined')).length).toBe(1);
		await clearAdmissions(db, r.id, 0);
		expect(await listAdmissions(db, r.id, 0)).toEqual([]);
	});
});

describe('audit and delete', () => {
	it('keeps an audit trail, and deleting a release removes what is under it', async () => {
		const db = fresh();
		const r = await make(db);
		await audit(db, {
			guildId: G,
			releaseId: r.id,
			userId: YOU,
			actorId: ME,
			action: 'signed',
			now: 5,
		});
		expect((await listAudit(db, G))[0]).toMatchObject({ action: 'signed', userId: YOU });
		const v = (
			await addVersion(db, r, { text: 'Terms of the show, the first text.', clauses: [] }, ME)
		).version;
		await addSignature(db, {
			release: r,
			userId: YOU,
			version: v,
			now: 1,
			expiresAt: 0,
			method: 'click',
			source: 'discord',
			signedName: null,
			fieldValues: {},
		});
		await setRooms(db, r, [{ channelId: VC, kind: 'main' }]);
		await deleteRelease(db, G, r.id);
		expect(await getRelease(db, G, r.id)).toBeNull();
		expect(await listSignatures(db, r.id)).toEqual([]);
		expect(await listRooms(db, r.id)).toEqual([]);
	});
});

describe('recorder agents', () => {
	it('show the token once, keep only its hash, and stop working when revoked', async () => {
		const db = fresh();
		const made: any = await createAgent(db, G, 'Studio PC', ME, 100);
		expect(made.ok).toBe(true);
		expect(made.token).toMatch(/^sbra_/);
		const stored = await db
			.prepare('SELECT token_hash, token_prefix FROM recorder_agents')
			.first();
		expect(stored.token_hash).not.toContain(made.token);
		expect((await agentForToken(db, made.token))!.id).toBe(made.agent.id);
		expect(await agentForToken(db, 'sbra_' + 'x'.repeat(43))).toBeNull();
		expect(await agentForToken(db, 'nonsense')).toBeNull();
		await revokeAgent(db, G, made.agent.id, 200);
		expect(await agentForToken(db, made.token)).toBeNull();
	});

	it('hands out each job once and records its progress', async () => {
		const db = fresh();
		const made: any = await createAgent(db, G, 'Studio PC', ME, 100);
		const id = made.agent.id;
		const job = await enqueueJob(
			db,
			{
				agentId: id,
				guildId: G,
				releaseId: 1,
				sessionId: 7,
				type: 'start',
				payload: { channel_id: VC },
			},
			100
		);
		const first = await takeJobs(db, id, 101);
		expect(first.map((j) => j.id)).toEqual([job]);
		expect(first[0].payload.channel_id).toBe(VC);
		expect(await takeJobs(db, id, 102)).toEqual([]);
		expect(await setJobStatus(db, id, job, 'running', null, 103)).toBe(true);
		expect(await setJobStatus(db, id + 1, job, 'done', null, 104)).toBe(false);
	});

	it('records events and artifacts, ignoring junk', async () => {
		const db = fresh();
		expect(
			await addEvents(db, G, 7, [
				{ type: 'recording_started' },
				{ type: 'speaker_skipped', userId: YOU, detail: 'not signed' },
				{ type: 'drop table' },
			])
		).toBe(2);
		expect((await listEvents(db, 7)).map((e) => e.type)).toEqual([
			'recording_started',
			'speaker_skipped',
		]);
		expect(
			await addArtifacts(db, G, 7, [
				{ name: '../../etc/passwd', bytes: 5, kind: 'video' },
				{ name: 'a.mp4', bytes: 10, kind: 'video' },
			])
		).toBe(2);
		expect((await listArtifacts(db, 7)).map((a) => a.name)).toEqual(['etcpasswd', 'a.mp4']);
	});
});
