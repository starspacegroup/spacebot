/**
 * What the recorder agent routes share: the agent behind a bearer token, and the check that a
 * session belongs to that agent's release. An agent can only ever touch sessions of releases that
 * name it, so one owner's token cannot reach another server's recording.
 */
import { agentForToken, touchAgent, type Agent } from '../db/recorder.js';
import { getRelease, getSession, type ReleaseSession } from '../db/releases.js';
import type { Release } from '../releases/engine.js';

export async function authAgent(request: Request, db: any): Promise<Agent | null> {
	const auth = request.headers.get('Authorization') ?? '';
	if (!auth.startsWith('Bearer ')) return null;
	return agentForToken(db, auth.slice(7).trim());
}

export async function beat(request: Request, db: any, agent: Agent) {
	const v = request.headers.get('X-Agent-Version');
	await touchAgent(db, agent.id, v);
}

export async function sessionFor(
	db: any,
	agent: Agent,
	sessionId: number
): Promise<{ session: ReleaseSession; release: Release } | null> {
	if (!Number.isInteger(sessionId) || sessionId <= 0) return null;
	const session = await getSession(db, sessionId);
	if (!session) return null;
	const row = await db
		.prepare('SELECT guild_id FROM releases WHERE id = ?')
		.bind(session.releaseId)
		.first();
	if (!row || String(row.guild_id) !== agent.guildId) return null;
	const release = await getRelease(db, agent.guildId, session.releaseId);
	if (!release || release.recordAgentId !== agent.id) return null;
	return { session, release };
}
