/**
 * The recording agent a server owner runs on their own machine: its token, the jobs sent to it,
 * and what it reports back. Only a hash of the token is stored; the token is shown once.
 */
import { LIMITS } from '../releases/engine.js';
import { nowSeconds } from './releases.js';

const nullable = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));
const nullableNumber = (v: unknown) =>
	v === null || v === undefined || v === '' ? null : Number(v);

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return 'sbra_' + btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export type Agent = {
	id: number;
	guildId: string;
	name: string;
	tokenPrefix: string;
	createdAt: number;
	lastSeenAt: number | null;
	version: string | null;
	revokedAt: number | null;
};

const rowToAgent = (r: any): Agent => ({
	id: Number(r.id),
	guildId: String(r.guild_id),
	name: r.name,
	tokenPrefix: r.token_prefix,
	createdAt: Number(r.created_at),
	lastSeenAt: nullableNumber(r.last_seen_at),
	version: nullable(r.version),
	revokedAt: nullableNumber(r.revoked_at),
});

/** Make an agent. The returned token is the only time it can be read. */
export async function createAgent(
	db: any,
	guildId: string,
	name: string,
	userId: string | null,
	now = nowSeconds()
): Promise<{ ok: true; agent: Agent; token: string } | { ok: false; error: string }> {
	const clean = name.trim().slice(0, 60);
	if (!clean) return { ok: false, error: 'Give the agent a name.' };
	const n = await db
		.prepare(
			'SELECT COUNT(*) AS n FROM recorder_agents WHERE guild_id = ? AND revoked_at IS NULL'
		)
		.bind(guildId)
		.first();
	if (Number(n?.n ?? 0) >= LIMITS.agentsPerServer)
		return { ok: false, error: `A server can have ${LIMITS.agentsPerServer} agents.` };
	const token = newToken();
	const res = await db
		.prepare(
			`INSERT INTO recorder_agents (guild_id, name, token_hash, token_prefix, created_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`
		)
		.bind(guildId, clean, await sha256Hex(token), token.slice(0, 9), userId, now)
		.run();
	const id = Number(res.meta?.last_row_id);
	return { ok: true, agent: (await getAgent(db, guildId, id))!, token };
}

export async function getAgent(db: any, guildId: string, id: number): Promise<Agent | null> {
	const r = await db
		.prepare('SELECT * FROM recorder_agents WHERE guild_id = ? AND id = ?')
		.bind(guildId, id)
		.first();
	return r ? rowToAgent(r) : null;
}

export async function listAgents(db: any, guildId: string): Promise<Agent[]> {
	const { results } = await db
		.prepare(
			'SELECT * FROM recorder_agents WHERE guild_id = ? AND revoked_at IS NULL ORDER BY id'
		)
		.bind(guildId)
		.all();
	return (results ?? []).map(rowToAgent);
}

/** The agent a bearer token belongs to, or null (also for a revoked agent). */
export async function agentForToken(db: any, token: string): Promise<Agent | null> {
	if (!/^sbra_[A-Za-z0-9_-]{40,}$/.test(token)) return null;
	const r = await db
		.prepare('SELECT * FROM recorder_agents WHERE token_hash = ? AND revoked_at IS NULL')
		.bind(await sha256Hex(token))
		.first();
	return r ? rowToAgent(r) : null;
}

export async function touchAgent(db: any, id: number, version: string | null, now = nowSeconds()) {
	await db
		.prepare(
			'UPDATE recorder_agents SET last_seen_at = ?, version = COALESCE(?, version) WHERE id = ?'
		)
		.bind(now, version ? version.slice(0, 40) : null, id)
		.run();
}

export async function revokeAgent(db: any, guildId: string, id: number, now = nowSeconds()) {
	await db
		.prepare('UPDATE recorder_agents SET revoked_at = ? WHERE guild_id = ? AND id = ?')
		.bind(now, guildId, id)
		.run();
	// Anything it had not finished is dropped.
	await db
		.prepare(
			`UPDATE recorder_jobs SET status = 'failed', detail = 'agent revoked', updated_at = ?
			  WHERE agent_id = ? AND status IN ('queued', 'sent', 'running')`
		)
		.bind(now, id)
		.run();
}

export type Job = {
	id: number;
	agentId: number;
	guildId: string;
	releaseId: number;
	sessionId: number;
	type: 'start' | 'stop';
	status: 'queued' | 'sent' | 'running' | 'done' | 'failed';
	detail: string | null;
	payload: Record<string, any>;
	createdAt: number;
};

const rowToJob = (r: any): Job => {
	let payload: Record<string, any> = {};
	try {
		payload = JSON.parse(r.payload || '{}');
	} catch {
		// A damaged payload is an empty one.
	}
	return {
		id: Number(r.id),
		agentId: Number(r.agent_id),
		guildId: String(r.guild_id),
		releaseId: Number(r.release_id),
		sessionId: Number(r.session_id),
		type: r.type,
		status: r.status,
		detail: nullable(r.detail),
		payload,
		createdAt: Number(r.created_at),
	};
};

export async function enqueueJob(
	db: any,
	j: {
		agentId: number;
		guildId: string;
		releaseId: number;
		sessionId: number;
		type: 'start' | 'stop';
		payload: Record<string, any>;
	},
	now = nowSeconds()
): Promise<number> {
	const res = await db
		.prepare(
			`INSERT INTO recorder_jobs (agent_id, guild_id, release_id, session_id, type, payload, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(
			j.agentId,
			j.guildId,
			j.releaseId,
			j.sessionId,
			j.type,
			JSON.stringify(j.payload),
			now,
			now
		)
		.run();
	return Number(res.meta?.last_row_id);
}

/** Jobs the agent has not seen yet; they are marked sent as they go out. */
export async function takeJobs(db: any, agentId: number, now = nowSeconds()): Promise<Job[]> {
	const { results } = await db
		.prepare(
			`SELECT * FROM recorder_jobs WHERE agent_id = ? AND status = 'queued' ORDER BY id LIMIT 10`
		)
		.bind(agentId)
		.all();
	const jobs = (results ?? []).map(rowToJob);
	for (const j of jobs)
		await db
			.prepare(
				`UPDATE recorder_jobs SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'queued'`
			)
			.bind(now, j.id)
			.run();
	return jobs;
}

export async function setJobStatus(
	db: any,
	agentId: number,
	jobId: number,
	status: 'running' | 'done' | 'failed',
	detail: string | null,
	now = nowSeconds()
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE recorder_jobs SET status = ?, detail = ?, updated_at = ?
			 WHERE id = ? AND agent_id = ?`
		)
		.bind(status, detail ? detail.slice(0, 300) : null, now, jobId, agentId)
		.run();
	return Number(res.meta?.changes ?? 0) > 0;
}

export async function listJobs(db: any, guildId: string, sessionId: number): Promise<Job[]> {
	const { results } = await db
		.prepare('SELECT * FROM recorder_jobs WHERE guild_id = ? AND session_id = ? ORDER BY id')
		.bind(guildId, sessionId)
		.all();
	return (results ?? []).map(rowToJob);
}

export const EVENT_TYPES = [
	'agent_joined',
	'agent_left',
	'speaker_started',
	'speaker_skipped',
	'recording_started',
	'recording_stopped',
	'error',
] as const;

export async function addEvents(
	db: any,
	guildId: string,
	sessionId: number,
	events: { type: string; userId?: string | null; at?: string; detail?: string | null }[],
	now = nowSeconds()
): Promise<number> {
	let n = 0;
	for (const e of events.slice(0, 200)) {
		if (!(EVENT_TYPES as readonly string[]).includes(e.type)) continue;
		const at = e.at ? Math.floor(Date.parse(e.at) / 1000) : now;
		await db
			.prepare(
				'INSERT INTO recorder_events (session_id, guild_id, type, user_id, detail, at) VALUES (?, ?, ?, ?, ?, ?)'
			)
			.bind(
				sessionId,
				guildId,
				e.type,
				e.userId && /^\d{17,20}$/.test(e.userId) ? e.userId : null,
				e.detail ? String(e.detail).slice(0, 300) : null,
				Number.isFinite(at) ? at : now
			)
			.run();
		n++;
	}
	return n;
}

export async function listEvents(db: any, sessionId: number, limit = 200) {
	const { results } = await db
		.prepare('SELECT * FROM recorder_events WHERE session_id = ? ORDER BY id LIMIT ?')
		.bind(sessionId, limit)
		.all();
	return (results ?? []).map((r: any) => ({
		type: String(r.type),
		userId: nullable(r.user_id),
		detail: nullable(r.detail),
		at: Number(r.at),
	}));
}

export async function addArtifacts(
	db: any,
	guildId: string,
	sessionId: number,
	files: { name: string; bytes: number; kind: string }[],
	now = nowSeconds()
): Promise<number> {
	let n = 0;
	for (const f of files.slice(0, 50)) {
		const name = String(f.name ?? '')
			.replace(/[^\w.\- ]/g, '')
			.replace(/^[.\s]+/, '')
			.slice(0, 120);
		if (!name) continue;
		await db
			.prepare(
				'INSERT INTO recorder_artifacts (session_id, guild_id, name, bytes, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)'
			)
			.bind(
				sessionId,
				guildId,
				name,
				Math.max(0, Math.trunc(Number(f.bytes) || 0)),
				String(f.kind ?? 'file').slice(0, 20),
				now
			)
			.run();
		n++;
	}
	return n;
}

export async function listArtifacts(db: any, sessionId: number) {
	const { results } = await db
		.prepare(
			'SELECT name, bytes, kind, created_at FROM recorder_artifacts WHERE session_id = ? ORDER BY id'
		)
		.bind(sessionId)
		.all();
	return (results ?? []).map((r: any) => ({
		name: String(r.name),
		bytes: Number(r.bytes),
		kind: String(r.kind),
		createdAt: Number(r.created_at),
	}));
}
