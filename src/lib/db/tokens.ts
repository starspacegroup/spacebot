/**
 * Server tokens: saving, loading and awarding. The rules themselves are in
 * src/lib/tokens/engine.ts; this file is the part that touches D1.
 *
 * Balances change with one SQL statement that clamps in the database (`MIN(cap, MAX(0, balance +
 * ?))`), so two awards that land together still add up. The ledger line next to it is written
 * afterwards from what the statement returned.
 */

import { log } from '../log.js';
import {
	LIMITS,
	applyDelta,
	emptyProgress,
	milestonesCrossed,
	shouldAnnounce,
	step,
	type Event,
	type Progress,
	type Rule,
	type TokenSettings,
} from '../tokens/engine.js';

export type Token = TokenSettings & { id: number; guildId: string };
export type TokenWithRules = Token & { rules: Rule[] };

const parseList = (raw: unknown): string[] => {
	try {
		const v = JSON.parse(String(raw ?? '[]'));
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
};
const parseNumbers = (raw: unknown): number[] =>
	parseList(raw)
		.map(Number)
		.filter((n) => Number.isFinite(n));

export const rowToToken = (r: any): Token => ({
	id: Number(r.id),
	guildId: String(r.guild_id),
	name: r.name,
	plural: r.plural,
	emoji: r.emoji ?? '',
	description: r.description ?? '',
	enabled: !!r.enabled,
	maxBalance:
		r.max_balance === null || r.max_balance === undefined ? null : Number(r.max_balance),
	announceChannelId: r.announce_channel_id || null,
	announceMode: (r.announce_mode as any) || 'off',
	milestones: parseNumbers(r.milestones),
	announceText: r.announce_text ?? '',
	dmMember: !!r.dm_member,
});

export const rowToRule = (r: any): Rule => ({
	id: Number(r.id),
	kind: r.kind,
	enabled: !!r.enabled,
	amount: Number(r.amount),
	every: Number(r.every),
	cooldownSeconds: Number(r.cooldown_seconds ?? 0),
	dailyCap: r.daily_cap === null || r.daily_cap === undefined ? null : Number(r.daily_cap),
	minLength: Number(r.min_length ?? 0),
	skipAlone: !!r.skip_alone,
	skipMuted: !!r.skip_muted,
	channelMode: (r.channel_mode as any) || 'all',
	channelIds: parseList(r.channel_ids),
	excludedRoleIds: parseList(r.excluded_role_ids),
});

// ---------------------------------------------------------------------------------------------
// Tokens and their rules
// ---------------------------------------------------------------------------------------------

export async function listTokens(db: any, guildId: string): Promise<TokenWithRules[]> {
	const [tokens, rules] = await Promise.all([
		db.prepare('SELECT * FROM tokens WHERE guild_id = ? ORDER BY id').bind(guildId).all(),
		db.prepare('SELECT * FROM token_rules WHERE guild_id = ? ORDER BY id').bind(guildId).all(),
	]);
	const byToken = new Map<number, Rule[]>();
	for (const r of rules.results || []) {
		const list = byToken.get(Number(r.token_id)) ?? [];
		list.push(rowToRule(r));
		byToken.set(Number(r.token_id), list);
	}
	return (tokens.results || []).map((t: any) => ({
		...rowToToken(t),
		rules: byToken.get(Number(t.id)) ?? [],
	}));
}

export async function getToken(db: any, guildId: string, id: number) {
	return (await listTokens(db, guildId)).find((t) => t.id === id) ?? null;
}

/** A token by what a member typed: its name or plural, any case. */
export function findToken<T extends Pick<Token, 'id' | 'name' | 'plural'>>(
	tokens: T[],
	query: unknown
): T | null {
	const q = String(query ?? '')
		.trim()
		.toLowerCase();
	if (!q) return null;
	return tokens.find((t) => t.name.toLowerCase() === q || t.plural.toLowerCase() === q) ?? null;
}

export async function createToken(
	db: any,
	guildId: string,
	settings: TokenSettings,
	rules: Array<Omit<Rule, 'id'>>,
	actorId: string
): Promise<
	| { ok: true; id: number; error?: undefined }
	| { ok: false; error: 'limit' | 'name' | 'failed'; id?: undefined }
> {
	try {
		const count = await db
			.prepare('SELECT COUNT(*) AS n FROM tokens WHERE guild_id = ?')
			.bind(guildId)
			.first();
		if (Number(count?.n ?? 0) >= LIMITS.tokensPerServer) return { ok: false, error: 'limit' };
		const dup = await db
			.prepare('SELECT 1 AS x FROM tokens WHERE guild_id = ? AND lower(name) = lower(?)')
			.bind(guildId, settings.name)
			.first();
		if (dup) return { ok: false, error: 'name' };
		const res = await db
			.prepare(
				`INSERT INTO tokens (guild_id, name, plural, emoji, description, enabled, max_balance,
				   announce_channel_id, announce_mode, milestones, announce_text, dm_member, created_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				guildId,
				settings.name,
				settings.plural,
				settings.emoji,
				settings.description,
				settings.enabled ? 1 : 0,
				settings.maxBalance,
				settings.announceChannelId,
				settings.announceMode,
				JSON.stringify(settings.milestones),
				settings.announceText,
				settings.dmMember ? 1 : 0,
				actorId
			)
			.run();
		const id = Number(res?.meta?.last_row_id);
		await saveRules(db, guildId, id, rules);
		return { ok: true, id };
	} catch (err) {
		log.error('[Tokens] create failed:', err);
		return { ok: false, error: 'failed' };
	}
}

export async function updateToken(
	db: any,
	guildId: string,
	id: number,
	settings: TokenSettings
): Promise<'ok' | 'name' | 'missing' | 'failed'> {
	try {
		const dup = await db
			.prepare(
				'SELECT 1 AS x FROM tokens WHERE guild_id = ? AND lower(name) = lower(?) AND id != ?'
			)
			.bind(guildId, settings.name, id)
			.first();
		if (dup) return 'name';
		const res = await db
			.prepare(
				`UPDATE tokens SET name = ?, plural = ?, emoji = ?, description = ?, enabled = ?,
				   max_balance = ?, announce_channel_id = ?, announce_mode = ?, milestones = ?,
				   announce_text = ?, dm_member = ?, updated_at = CURRENT_TIMESTAMP
				 WHERE id = ? AND guild_id = ?`
			)
			.bind(
				settings.name,
				settings.plural,
				settings.emoji,
				settings.description,
				settings.enabled ? 1 : 0,
				settings.maxBalance,
				settings.announceChannelId,
				settings.announceMode,
				JSON.stringify(settings.milestones),
				settings.announceText,
				settings.dmMember ? 1 : 0,
				id,
				guildId
			)
			.run();
		if (!res?.meta?.changes) return 'missing';
		// A lower cap trims what people hold above it.
		if (settings.maxBalance !== null) {
			await db
				.prepare('UPDATE token_balances SET balance = MIN(balance, ?) WHERE token_id = ?')
				.bind(settings.maxBalance, id)
				.run();
		}
		return 'ok';
	} catch (err) {
		log.error('[Tokens] update failed:', err);
		return 'failed';
	}
}

/** Replace a token's rules: rules with an id are updated, ones without are added, the rest go. */
export async function saveRules(
	db: any,
	guildId: string,
	tokenId: number,
	rules: Array<Omit<Rule, 'id'> & { id?: number }>
) {
	const existing = await db
		.prepare('SELECT id FROM token_rules WHERE token_id = ? AND guild_id = ?')
		.bind(tokenId, guildId)
		.all();
	const have = new Set<number>((existing.results || []).map((r: any) => Number(r.id)));
	const keep = new Set<number>();
	const stmts: any[] = [];
	for (const r of rules.slice(0, LIMITS.rulesPerToken)) {
		const values = [
			r.kind,
			r.enabled ? 1 : 0,
			r.amount,
			r.every,
			r.cooldownSeconds,
			r.dailyCap,
			r.minLength,
			r.skipAlone ? 1 : 0,
			r.skipMuted ? 1 : 0,
			r.channelMode,
			JSON.stringify(r.channelIds),
			JSON.stringify(r.excludedRoleIds),
		];
		if (r.id && have.has(r.id)) {
			keep.add(r.id);
			stmts.push(
				db
					.prepare(
						`UPDATE token_rules SET kind = ?, enabled = ?, amount = ?, every = ?,
						   cooldown_seconds = ?, daily_cap = ?, min_length = ?, skip_alone = ?, skip_muted = ?,
						   channel_mode = ?, channel_ids = ?, excluded_role_ids = ?
						 WHERE id = ? AND token_id = ? AND guild_id = ?`
					)
					.bind(...values, r.id, tokenId, guildId)
			);
		} else {
			stmts.push(
				db
					.prepare(
						`INSERT INTO token_rules (token_id, guild_id, kind, enabled, amount, every,
						   cooldown_seconds, daily_cap, min_length, skip_alone, skip_muted, channel_mode,
						   channel_ids, excluded_role_ids)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
					)
					.bind(tokenId, guildId, ...values)
			);
		}
	}
	for (const id of have) {
		if (keep.has(id)) continue;
		stmts.push(db.prepare('DELETE FROM token_progress WHERE rule_id = ?').bind(id));
		stmts.push(
			db.prepare('DELETE FROM token_rules WHERE id = ? AND token_id = ?').bind(id, tokenId)
		);
	}
	if (stmts.length) await db.batch(stmts);
}

/** Delete a token with everything that hangs off it. */
export async function deleteToken(db: any, guildId: string, id: number): Promise<boolean> {
	const own = await db
		.prepare('SELECT 1 AS x FROM tokens WHERE id = ? AND guild_id = ?')
		.bind(id, guildId)
		.first();
	if (!own) return false;
	await db.batch([
		db
			.prepare(
				'DELETE FROM token_progress WHERE rule_id IN (SELECT id FROM token_rules WHERE token_id = ?)'
			)
			.bind(id),
		db.prepare('DELETE FROM token_rules WHERE token_id = ?').bind(id),
		db.prepare('DELETE FROM token_balances WHERE token_id = ?').bind(id),
		db.prepare('DELETE FROM token_ledger WHERE token_id = ?').bind(id),
		db.prepare('DELETE FROM tokens WHERE id = ? AND guild_id = ?').bind(id, guildId),
	]);
	return true;
}

/** Delete everything a server has (the server is being deleted). */
export async function deleteGuildTokens(db: any, guildId: string) {
	await db.batch([
		db
			.prepare(
				'DELETE FROM token_progress WHERE rule_id IN (SELECT id FROM token_rules WHERE guild_id = ?)'
			)
			.bind(guildId),
		db.prepare('DELETE FROM token_rules WHERE guild_id = ?').bind(guildId),
		db.prepare('DELETE FROM token_balances WHERE guild_id = ?').bind(guildId),
		db.prepare('DELETE FROM token_ledger WHERE guild_id = ?').bind(guildId),
		db.prepare('DELETE FROM tokens WHERE guild_id = ?').bind(guildId),
	]);
}

// ---------------------------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------------------------

export async function getBalances(db: any, guildId: string, userId: string) {
	const { results } = await db
		.prepare(
			'SELECT token_id, balance, lifetime FROM token_balances WHERE guild_id = ? AND user_id = ?'
		)
		.bind(guildId, userId)
		.all();
	return new Map<number, { balance: number; lifetime: number }>(
		(results || []).map((r: any) => [
			Number(r.token_id),
			{ balance: Number(r.balance), lifetime: Number(r.lifetime) },
		])
	);
}

export async function leaderboard(
	db: any,
	guildId: string,
	tokenId: number,
	limit = 10,
	offset = 0
) {
	const { results } = await db
		.prepare(
			`SELECT user_id, balance, lifetime FROM token_balances
			 WHERE token_id = ? AND guild_id = ? AND balance > 0
			 ORDER BY balance DESC, lifetime DESC, user_id LIMIT ? OFFSET ?`
		)
		.bind(tokenId, guildId, Math.min(100, Math.max(1, limit)), Math.max(0, offset))
		.all();
	return (results || []).map((r: any) => ({
		userId: String(r.user_id),
		balance: Number(r.balance),
		lifetime: Number(r.lifetime),
	}));
}

export async function tokenStats(db: any, guildId: string) {
	const { results } = await db
		.prepare(
			`SELECT token_id, COUNT(*) AS holders, COALESCE(SUM(balance), 0) AS total
			 FROM token_balances WHERE guild_id = ? AND balance > 0 GROUP BY token_id`
		)
		.bind(guildId)
		.all();
	return new Map<number, { holders: number; total: number }>(
		(results || []).map((r: any) => [
			Number(r.token_id),
			{ holders: Number(r.holders), total: Number(r.total) },
		])
	);
}

export type Change = {
	tokenId: number;
	guildId: string;
	userId: string;
	delta: number;
	max: number | null;
	source: 'rule' | 'manual' | 'reset';
	ruleId?: number | null;
	actorId?: string | null;
	note?: string | null;
};

export type Applied = { before: number; after: number; applied: number };

/**
 * Change one balance by `delta` (clamped to 0..cap in SQL) and write the ledger line.
 * Returns what actually moved.
 */
export async function changeBalance(db: any, c: Change): Promise<Applied> {
	const ceiling = c.max ?? Number.MAX_SAFE_INTEGER;
	const prev = await db
		.prepare('SELECT balance FROM token_balances WHERE token_id = ? AND user_id = ?')
		.bind(c.tokenId, c.userId)
		.first();
	const before = Number(prev?.balance ?? 0);
	const start = applyDelta(0, 0, Math.max(0, c.delta), c.max); // first-time row value
	const row = await db
		.prepare(
			`INSERT INTO token_balances (token_id, guild_id, user_id, balance, lifetime)
			 VALUES (?1, ?2, ?3, ?4, ?4)
			 ON CONFLICT(token_id, user_id) DO UPDATE SET
			   balance = MIN(?5, MAX(0, balance + ?6)),
			   lifetime = lifetime + MAX(0, MIN(?5, MAX(0, balance + ?6)) - balance),
			   updated_at = CURRENT_TIMESTAMP
			 RETURNING balance`
		)
		.bind(c.tokenId, c.guildId, c.userId, start.balance, ceiling, c.delta)
		.first();
	const after = Number(row?.balance ?? start.balance);
	const applied = after - before;
	if (applied !== 0 || c.source === 'manual') {
		await db
			.prepare(
				`INSERT INTO token_ledger (token_id, guild_id, user_id, delta, balance_after, source, rule_id, actor_id, note)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				c.tokenId,
				c.guildId,
				c.userId,
				applied,
				after,
				c.source,
				c.ruleId ?? null,
				c.actorId ?? null,
				c.note ? String(c.note).slice(0, 200) : null
			)
			.run();
	}
	return { before, after, applied };
}

/** Give, take or set. `set` becomes a give/take of the difference. */
export async function adjustBalance(
	db: any,
	token: Pick<Token, 'id' | 'guildId' | 'maxBalance'>,
	userId: string,
	mode: 'give' | 'take' | 'set',
	amount: number,
	actorId: string,
	note?: string | null
): Promise<Applied> {
	let delta = mode === 'take' ? -amount : amount;
	if (mode === 'set') {
		const cur = await db
			.prepare('SELECT balance FROM token_balances WHERE token_id = ? AND user_id = ?')
			.bind(token.id, userId)
			.first();
		delta = amount - Number(cur?.balance ?? 0);
	}
	return changeBalance(db, {
		tokenId: token.id,
		guildId: token.guildId,
		userId,
		delta,
		max: token.maxBalance,
		source: 'manual',
		actorId,
		note,
	});
}

/** Everyone's balance goes to 0 (the history stays, with a line saying so). */
export async function resetToken(db: any, guildId: string, tokenId: number, actorId: string) {
	await db.batch([
		db
			.prepare(
				`INSERT INTO token_ledger (token_id, guild_id, user_id, delta, balance_after, source, actor_id, note)
				 SELECT token_id, guild_id, user_id, -balance, 0, 'reset', ?, 'Reset by an admin'
				 FROM token_balances WHERE token_id = ? AND guild_id = ? AND balance > 0`
			)
			.bind(actorId, tokenId, guildId),
		db
			.prepare(
				'UPDATE token_balances SET balance = 0, updated_at = CURRENT_TIMESTAMP WHERE token_id = ? AND guild_id = ?'
			)
			.bind(tokenId, guildId),
		db
			.prepare(
				'DELETE FROM token_progress WHERE rule_id IN (SELECT id FROM token_rules WHERE token_id = ?)'
			)
			.bind(tokenId),
	]);
}

export async function recentLedger(db: any, guildId: string, tokenId: number | null, limit = 50) {
	const { results } = await db
		.prepare(
			`SELECT l.id, l.token_id, l.user_id, l.delta, l.balance_after, l.source, l.actor_id, l.note, l.created_at
			 FROM token_ledger l WHERE l.guild_id = ? ${tokenId ? 'AND l.token_id = ?' : ''}
			 ORDER BY l.id DESC LIMIT ?`
		)
		.bind(...(tokenId ? [guildId, tokenId, limit] : [guildId, limit]))
		.all();
	return (results || []).map((r: any) => ({
		id: Number(r.id),
		tokenId: Number(r.token_id),
		userId: String(r.user_id),
		delta: Number(r.delta),
		balanceAfter: Number(r.balance_after),
		source: String(r.source),
		actorId: r.actor_id ? String(r.actor_id) : null,
		note: r.note ? String(r.note) : null,
		createdAt: String(r.created_at),
	}));
}

// ---------------------------------------------------------------------------------------------
// Earning
// ---------------------------------------------------------------------------------------------

/** What an award produced, for the caller to announce. */
export type Award = {
	guildId: string;
	token: Token;
	userId: string;
	userName: string;
	amount: number;
	before: number;
	after: number;
	reason: 'message' | 'voice' | 'manual';
	milestone?: number;
};

/** Enabled tokens that have at least one enabled rule of this kind, with those rules. */
async function activeRules(db: any, where: string, binds: unknown[], kind: string) {
	const { results } = await db
		.prepare(
			`SELECT r.*, t.name AS t_name, t.plural AS t_plural, t.emoji AS t_emoji,
			        t.description AS t_description, t.max_balance AS t_max,
			        t.announce_channel_id AS t_channel, t.announce_mode AS t_mode,
			        t.milestones AS t_milestones, t.announce_text AS t_text, t.dm_member AS t_dm
			 FROM token_rules r JOIN tokens t ON t.id = r.token_id
			 WHERE t.enabled = 1 AND r.enabled = 1 AND r.kind = ? AND ${where}`
		)
		.bind(kind, ...binds)
		.all();
	return (results || []).map((row: any) => ({
		rule: rowToRule(row),
		guildId: String(row.guild_id),
		token: rowToToken({
			id: row.token_id,
			guild_id: row.guild_id,
			name: row.t_name,
			plural: row.t_plural,
			emoji: row.t_emoji,
			description: row.t_description,
			enabled: 1,
			max_balance: row.t_max,
			announce_channel_id: row.t_channel,
			announce_mode: row.t_mode,
			milestones: row.t_milestones,
			announce_text: row.t_text,
			dm_member: row.t_dm,
		}),
	}));
}

/** D1 allows 100 bound values in one query: stay under it, and ask in chunks. */
const MAX_PARAMS = 90;

async function loadProgress(db: any, ruleIds: number[], userIds: string[]) {
	const out = new Map<string, Progress>();
	if (!ruleIds.length || !userIds.length) return out;
	const chunk = Math.max(1, MAX_PARAMS - ruleIds.length);
	const rules = ruleIds.map(() => '?').join(',');
	for (let at = 0; at < userIds.length; at += chunk) {
		const group = userIds.slice(at, at + chunk);
		const users = group.map(() => '?').join(',');
		const { results } = await db
			.prepare(
				`SELECT * FROM token_progress WHERE rule_id IN (${rules}) AND user_id IN (${users})`
			)
			.bind(...ruleIds, ...group)
			.all();
		for (const r of results || []) {
			out.set(`${r.rule_id}:${r.user_id}`, {
				counter: Number(r.counter),
				lastCountedAt: r.last_counted_at === null ? null : Number(r.last_counted_at),
				day: String(r.day ?? ''),
				dayEarned: Number(r.day_earned),
			});
		}
	}
	return out;
}

/** What these people hold of these tokens right now (one read, in chunks). */
async function loadBalances(db: any, tokenIds: number[], userIds: string[]) {
	const out = new Map<string, { balance: number; lifetime: number }>();
	if (!tokenIds.length || !userIds.length) return out;
	const chunk = Math.max(1, MAX_PARAMS - tokenIds.length);
	const tokens = tokenIds.map(() => '?').join(',');
	for (let at = 0; at < userIds.length; at += chunk) {
		const group = userIds.slice(at, at + chunk);
		const users = group.map(() => '?').join(',');
		const { results } = await db
			.prepare(
				`SELECT token_id, user_id, balance, lifetime FROM token_balances
				 WHERE token_id IN (${tokens}) AND user_id IN (${users})`
			)
			.bind(...tokenIds, ...group)
			.all();
		for (const r of results || []) {
			out.set(`${r.token_id}:${r.user_id}`, {
				balance: Number(r.balance),
				lifetime: Number(r.lifetime),
			});
		}
	}
	return out;
}

const saveProgressStmt = (db: any, ruleId: number, userId: string, p: Progress) =>
	db
		.prepare(
			`INSERT INTO token_progress (rule_id, user_id, counter, last_counted_at, day, day_earned)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(rule_id, user_id) DO UPDATE SET counter = excluded.counter,
			   last_counted_at = excluded.last_counted_at, day = excluded.day, day_earned = excluded.day_earned`
		)
		.bind(ruleId, userId, p.counter, p.lastCountedAt, p.day, p.dayEarned);

/**
 * Write a rule's new progress only if nobody changed it since it was read. Two messages from one
 * person handled at the same moment both read the same old progress; only one write can win, and
 * the loser's award is dropped, so a burst cannot get past a cooldown or a daily cap.
 * `was` is null when there was no progress row yet.
 */
async function claimProgress(
	db: any,
	ruleId: number,
	userId: string,
	was: Progress | null,
	next: Progress
): Promise<boolean> {
	if (was === null) {
		const res = await db
			.prepare(
				`INSERT OR IGNORE INTO token_progress (rule_id, user_id, counter, last_counted_at, day, day_earned)
				 VALUES (?, ?, ?, ?, ?, ?)`
			)
			.bind(ruleId, userId, next.counter, next.lastCountedAt, next.day, next.dayEarned)
			.run();
		return Number(res?.meta?.changes ?? 0) === 1;
	}
	const res = await db
		.prepare(
			`UPDATE token_progress SET counter = ?, last_counted_at = ?, day = ?, day_earned = ?
			 WHERE rule_id = ? AND user_id = ? AND counter = ? AND IFNULL(last_counted_at, -1) = ?
			   AND day = ? AND day_earned = ?`
		)
		.bind(
			next.counter,
			next.lastCountedAt,
			next.day,
			next.dayEarned,
			ruleId,
			userId,
			was.counter,
			was.lastCountedAt ?? -1,
			was.day,
			was.dayEarned
		)
		.run();
	return Number(res?.meta?.changes ?? 0) === 1;
}

type Pending = { rule: Rule; token: Token; guildId: string; userId: string; userName: string };

/** Most statements sent to D1 in one batch. */
const BATCH = 80;

/**
 * Apply the awards the engine decided on, in as few D1 calls as possible: one read of the balances
 * involved, then the changes and their ledger lines in batches. The balance statement is relative
 * and clamps in SQL, so awards that land together still add up. Returns the awards worth
 * announcing (one per person and token, however many rules fired).
 */
async function settle(
	db: any,
	earned: Array<Pending & { award: number }>,
	reason: 'message' | 'voice'
): Promise<Award[]> {
	const wins = earned.filter((e) => e.award > 0);
	if (!wins.length) return [];
	const state = await loadBalances(
		db,
		[...new Set(wins.map((e) => e.token.id))],
		[...new Set(wins.map((e) => e.userId))]
	);
	const merged = new Map<string, Award>();
	const stmts: any[] = [];
	for (const e of wins) {
		const key = `${e.token.id}:${e.userId}`;
		const cur = state.get(key) ?? { balance: 0, lifetime: 0 };
		const next = applyDelta(cur.balance, cur.lifetime, e.award, e.token.maxBalance);
		if (next.applied <= 0) continue;
		state.set(key, { balance: next.balance, lifetime: next.lifetime });
		const ceiling = e.token.maxBalance ?? Number.MAX_SAFE_INTEGER;
		stmts.push(
			db
				.prepare(
					`INSERT INTO token_balances (token_id, guild_id, user_id, balance, lifetime)
					 VALUES (?1, ?2, ?3, ?4, ?4)
					 ON CONFLICT(token_id, user_id) DO UPDATE SET
					   balance = MIN(?5, MAX(0, balance + ?6)),
					   lifetime = lifetime + MAX(0, MIN(?5, MAX(0, balance + ?6)) - balance),
					   updated_at = CURRENT_TIMESTAMP`
				)
				.bind(e.token.id, e.guildId, e.userId, next.applied, ceiling, next.applied),
			db
				.prepare(
					`INSERT INTO token_ledger (token_id, guild_id, user_id, delta, balance_after, source, rule_id)
					 VALUES (?, ?, ?, ?, ?, 'rule', ?)`
				)
				.bind(e.token.id, e.guildId, e.userId, next.applied, next.balance, e.rule.id)
		);
		const prior = merged.get(key);
		if (prior) {
			prior.amount += next.applied;
			prior.after = next.balance;
		} else {
			merged.set(key, {
				guildId: e.guildId,
				token: e.token,
				userId: e.userId,
				userName: e.userName,
				amount: next.applied,
				before: cur.balance,
				after: next.balance,
				reason,
			});
		}
	}
	for (let at = 0; at < stmts.length; at += BATCH) await db.batch(stmts.slice(at, at + BATCH));
	const out: Award[] = [];
	for (const a of merged.values()) {
		if (!shouldAnnounce(a.token, a.before, a.after)) continue;
		const crossed = milestonesCrossed(a.before, a.after, a.token.milestones);
		if (crossed.length) a.milestone = crossed[crossed.length - 1];
		out.push(a);
	}
	return out;
}

/**
 * A member posted a message. Returns the awards that should be announced (none, usually).
 * Never throws: an earning problem must not lose the log line that came with the message.
 */
export async function awardForMessage(
	db: any,
	event: {
		guild_id: string;
		actor_id?: string | null;
		actor_name?: string | null;
		actor_is_bot?: boolean;
		channel_id?: string | null;
		details?: any;
	},
	now = Date.now()
): Promise<Award[]> {
	try {
		if (!db || !event.actor_id || event.actor_is_bot || event.details?.isBot) return [];
		const rules = await activeRules(db, 't.guild_id = ?', [event.guild_id], 'message');
		if (!rules.length) return [];
		const progress = await loadProgress(
			db,
			rules.map((r) => r.rule.id),
			[event.actor_id]
		);
		const ev: Event = {
			kind: 'message',
			channelId: String(event.channel_id ?? ''),
			length: Number(event.details?.contentLength ?? event.details?.content?.length ?? 0),
			roleIds: Array.isArray(event.details?.actor_roles)
				? event.details.actor_roles.map(String)
				: [],
			now,
		};
		const earned: Array<Pending & { award: number }> = [];
		for (const r of rules) {
			const key = `${r.rule.id}:${event.actor_id}`;
			const was = progress.get(key) ?? null;
			const before = was ?? emptyProgress();
			const out = step(r.rule, before, ev);
			if (JSON.stringify(out.progress) === JSON.stringify(before)) continue; // nothing counted
			// If another message of theirs got there first, this one is dropped (see claimProgress).
			if (!(await claimProgress(db, r.rule.id, event.actor_id, was, out.progress))) continue;
			earned.push({
				rule: r.rule,
				token: r.token,
				guildId: r.guildId,
				userId: event.actor_id,
				userName: event.actor_name ?? '',
				award: out.award,
			});
		}
		return await settle(db, earned, 'message');
	} catch (err) {
		log.error('[Tokens] message award failed:', err);
		return [];
	}
}

/** Most people looked at in one minute, so a big server cannot use up the minute job. */
export const VOICE_TICK_MAX = 400;
/** Most voice rules read in one minute (D1 takes 100 bound values per query). */
const VOICE_RULES_MAX = 40;
/** A snapshot row older than this is from a gateway that went quiet: it earns nothing. */
const VOICE_FRESH = '-5 minutes';

/**
 * One minute has passed: everyone in a voice channel of a server with a voice rule earns toward
 * it. Reads the live voice snapshot the gateway keeps. Bots and stale rows are ignored. When more
 * servers or people are in voice than one run can take, servers take turns by the minute and
 * people are picked at random, so nobody is starved for good.
 */
export async function awardForVoiceMinute(db: any, now = Date.now()): Promise<Award[]> {
	try {
		if (!db) return [];
		const all = await activeRules(db, '1 = 1', [], 'voice');
		if (!all.length) return [];

		// Servers take turns: start at a different one each minute, take them while the rules fit.
		const guildIds: string[] = [...new Set<string>(all.map((r) => String(r.guildId)))].sort();
		const start = Math.floor(now / 60_000) % guildIds.length;
		const picked = new Set<string>();
		let ruleCount = 0;
		for (let k = 0; k < guildIds.length; k++) {
			const g = guildIds[(start + k) % guildIds.length];
			const n = all.filter((r) => r.guildId === g).length;
			if (picked.size > 0 && ruleCount + n > VOICE_RULES_MAX) continue;
			picked.add(g);
			ruleCount += n;
		}
		const rules = all.filter((r) => picked.has(r.guildId));
		const marks = [...picked].map(() => '?').join(',');
		const { results } = await db
			.prepare(
				`SELECT guild_id, user_id, COALESCE(NULLIF(display_name, ''), user_name) AS name, channel_id,
				        self_mute, self_deaf, server_mute, server_deaf
				 FROM live_voice_states
				 WHERE guild_id IN (${marks}) AND COALESCE(is_bot, 0) = 0
				   AND updated_at > datetime('now', '${VOICE_FRESH}')
				 ORDER BY random() LIMIT ?`
			)
			.bind(...picked, VOICE_TICK_MAX)
			.all();
		const states = (results || []) as any[];
		if (!states.length) return [];
		// "Alone" counts the people (not bots) in the channel among those read; with a full minute
		// the sample is random, so only skip someone as alone when the sample is the whole room.
		const perChannel = new Map<string, number>();
		for (const s of states) {
			const k = `${s.guild_id}:${s.channel_id}`;
			perChannel.set(k, (perChannel.get(k) ?? 0) + 1);
		}
		const sampled = states.length >= VOICE_TICK_MAX;
		const progress = await loadProgress(
			db,
			rules.map((r) => r.rule.id),
			[...new Set(states.map((s) => String(s.user_id)))]
		);
		const earned: Array<Pending & { award: number }> = [];
		const writes: any[] = [];
		for (const s of states) {
			const userId = String(s.user_id);
			const ev: Event = {
				kind: 'voice',
				channelId: String(s.channel_id),
				alone: !sampled && (perChannel.get(`${s.guild_id}:${s.channel_id}`) ?? 0) <= 1,
				muted: !!(s.self_mute || s.self_deaf || s.server_mute || s.server_deaf),
				roleIds: [], // roles are not in the snapshot: role exclusions apply to messages only
				now,
			};
			for (const r of rules) {
				if (r.guildId !== String(s.guild_id)) continue;
				const before = progress.get(`${r.rule.id}:${userId}`) ?? emptyProgress();
				const out = step(r.rule, before, ev);
				if (JSON.stringify(out.progress) !== JSON.stringify(before)) {
					writes.push(saveProgressStmt(db, r.rule.id, userId, out.progress));
				}
				earned.push({
					rule: r.rule,
					token: r.token,
					guildId: r.guildId,
					userId,
					userName: String(s.name ?? ''),
					award: out.award,
				});
			}
		}
		for (let at = 0; at < writes.length; at += BATCH)
			await db.batch(writes.slice(at, at + BATCH));
		return await settle(db, earned, 'voice');
	} catch (err) {
		log.error('[Tokens] voice award failed:', err);
		return [];
	}
}

/**
 * In "every award" mode a message per award could flood a channel, so one person hears about one
 * token at most once every 10 minutes. Milestones always go through. Returns true when this
 * announcement may be sent (and records it).
 */
export const ANNOUNCE_GAP_MS = 10 * 60_000;

export async function mayAnnounce(db: any, a: Award, now = Date.now()): Promise<boolean> {
	if (a.milestone !== undefined) return true;
	try {
		const row = await db
			.prepare(
				`UPDATE token_balances SET last_announced_at = ?
				 WHERE token_id = ? AND user_id = ? AND (last_announced_at IS NULL OR last_announced_at <= ?)
				 RETURNING 1 AS ok`
			)
			.bind(now, a.token.id, a.userId, now - ANNOUNCE_GAP_MS)
			.first();
		return !!row;
	} catch {
		return false;
	}
}

export async function setTokenEnabled(db: any, guildId: string, id: number, enabled: boolean) {
	const res = await db
		.prepare(
			'UPDATE tokens SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND guild_id = ?'
		)
		.bind(enabled ? 1 : 0, id, guildId)
		.run();
	return !!res?.meta?.changes;
}
