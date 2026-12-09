/**
 * Server tokens: the rules, in pure functions (no database, no clock of their own).
 *
 * A server owner names a token (Star, Coin, Karma...) and says what earns it: a number of
 * messages, a number of minutes in voice. Everything that decides "how many tokens does this
 * event earn" lives here, so it can be tested hard; src/lib/db/tokens.ts only loads and saves.
 *
 * Guarantees (property-tested in src/tests/tokens-engine.test.ts):
 * - a balance is never negative and never above the token's cap;
 * - a rule never awards more than its daily cap in one UTC day;
 * - with no cooldown and no cap, N eligible events earn exactly floor(N / every) * amount;
 * - the day's counter resets at 00:00 UTC, and a clock that runs backwards earns nothing extra.
 */

import { lookup, renderTemplate } from '../automation/template-language.js';

export type RuleKind = 'message' | 'voice';
export const RULE_KINDS: readonly RuleKind[] = ['message', 'voice'];

export type ChannelMode = 'all' | 'only' | 'except';

export type Rule = {
	id: number;
	kind: RuleKind;
	enabled: boolean;
	/** Tokens given each time the rule fires. */
	amount: number;
	/** Fires after this many events: messages, or minutes in voice. */
	every: number;
	/** Messages only: seconds that must pass before the next message counts. */
	cooldownSeconds: number;
	/** Most tokens this rule gives one person per UTC day; null = no limit. */
	dailyCap: number | null;
	/** Messages only: shortest message that counts, in characters. */
	minLength: number;
	/** Voice only: nothing while the person is alone in the channel. */
	skipAlone: boolean;
	/** Voice only: nothing while the person is muted or deafened. */
	skipMuted: boolean;
	channelMode: ChannelMode;
	channelIds: string[];
	/** People with any of these roles never earn from this rule. */
	excludedRoleIds: string[];
};

/** What the engine remembers per rule and person. */
export type Progress = {
	/** Events counted toward the next award. */
	counter: number;
	/** When the last counted event happened (ms), for the cooldown. */
	lastCountedAt: number | null;
	/** UTC day the figures below belong to, YYYY-MM-DD. */
	day: string;
	/** Tokens this rule gave this person on `day`. */
	dayEarned: number;
};

export const emptyProgress = (): Progress => ({
	counter: 0,
	lastCountedAt: null,
	day: '',
	dayEarned: 0,
});

export type Event =
	| { kind: 'message'; channelId: string; length: number; roleIds: string[]; now: number }
	| {
			kind: 'voice';
			channelId: string;
			alone: boolean;
			muted: boolean;
			roleIds: string[];
			now: number;
	  };

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function channelAllowed(rule: Pick<Rule, 'channelMode' | 'channelIds'>, channelId: string) {
	if (rule.channelMode === 'only') return rule.channelIds.includes(channelId);
	if (rule.channelMode === 'except') return !rule.channelIds.includes(channelId);
	return true;
}

/** Does this event count for this rule at all? (Before any counting, cooldown or cap.) */
export function eligible(rule: Rule, ev: Event): boolean {
	if (!rule.enabled || rule.kind !== ev.kind) return false;
	if (!channelAllowed(rule, ev.channelId)) return false;
	if (rule.excludedRoleIds.some((r) => ev.roleIds.includes(r))) return false;
	if (ev.kind === 'message') return ev.length >= rule.minLength;
	if (rule.skipAlone && ev.alone) return false;
	if (rule.skipMuted && ev.muted) return false;
	return true;
}

/**
 * One event against one rule. Returns the new progress and the tokens earned (0 when nothing).
 * The input progress is never changed.
 */
export function step(
	rule: Rule,
	before: Progress,
	ev: Event
): { progress: Progress; award: number } {
	// A new UTC day starts the daily figure again. A clock that went backwards (an earlier day than
	// the one stored) keeps the stored day, so going back never opens a second allowance.
	const today = utcDay(ev.now);
	const progress: Progress = { ...before };
	if (!progress.day || today > progress.day) {
		progress.day = today;
		progress.dayEarned = 0;
	}

	if (!eligible(rule, ev)) return { progress, award: 0 };

	if (
		ev.kind === 'message' &&
		rule.cooldownSeconds > 0 &&
		progress.lastCountedAt !== null &&
		ev.now >= progress.lastCountedAt &&
		ev.now - progress.lastCountedAt < rule.cooldownSeconds * 1000
	) {
		return { progress, award: 0 }; // too soon after the last one: does not count
	}

	progress.counter += 1;
	progress.lastCountedAt = ev.now;
	if (progress.counter < rule.every) return { progress, award: 0 };

	progress.counter = 0;
	let award = rule.amount;
	if (rule.dailyCap !== null)
		award = Math.min(award, Math.max(0, rule.dailyCap - progress.dayEarned));
	progress.dayEarned += award;
	return { progress, award };
}

/** A balance after a change: never below 0, never above the cap. `applied` is what really moved. */
export function applyDelta(
	balance: number,
	lifetime: number,
	delta: number,
	max: number | null
): { balance: number; lifetime: number; applied: number } {
	const ceiling = max === null ? Number.MAX_SAFE_INTEGER : max;
	const next = Math.min(ceiling, Math.max(0, balance + delta));
	const applied = next - balance;
	return { balance: next, lifetime: lifetime + Math.max(0, applied), applied };
}

/** Milestones passed when a balance goes from `before` to `after` (only upward). */
export function milestonesCrossed(before: number, after: number, milestones: number[]): number[] {
	return milestones.filter((m) => before < m && m <= after).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// What an owner may type in. Everything is checked here, once, for the page and the API alike.
// ---------------------------------------------------------------------------------------------

export const LIMITS = {
	tokensPerServer: 5,
	rulesPerToken: 10,
	name: 32,
	emoji: 64,
	description: 200,
	announceText: 500,
	amount: 10_000,
	everyMessage: 10_000,
	everyMinutes: 1_440,
	cooldown: 86_400,
	dailyCap: 1_000_000,
	minLength: 2_000,
	maxBalance: 1_000_000_000,
	channels: 50,
	roles: 25,
	milestones: 10,
} as const;

const SNOWFLAKE = /^\d{17,20}$/;
const isInt = (n: unknown, min: number, max: number): n is number =>
	typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
const ids = (v: unknown, max: number): string[] | null => {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v) || v.length > max) return null;
	const out = [...new Set(v.map(String))];
	return out.every((s) => SNOWFLAKE.test(s)) ? out : null;
};

export type Checked<T> =
	{ ok: true; value: T; errors?: undefined } | { ok: false; errors: string[]; value?: undefined };

export function checkRule(input: any): Checked<Omit<Rule, 'id'>> {
	const errors: string[] = [];
	const kind = input?.kind;
	if (!RULE_KINDS.includes(kind)) errors.push('kind');
	const maxEvery = kind === 'voice' ? LIMITS.everyMinutes : LIMITS.everyMessage;
	if (!isInt(input?.amount, 1, LIMITS.amount)) errors.push('amount');
	if (!isInt(input?.every, 1, maxEvery)) errors.push('every');
	const cooldown = input?.cooldownSeconds ?? 0;
	if (!isInt(cooldown, 0, LIMITS.cooldown)) errors.push('cooldownSeconds');
	const cap = input?.dailyCap ?? null;
	if (cap !== null && !isInt(cap, 1, LIMITS.dailyCap)) errors.push('dailyCap');
	const minLength = input?.minLength ?? 0;
	if (!isInt(minLength, 0, LIMITS.minLength)) errors.push('minLength');
	const mode = input?.channelMode ?? 'all';
	if (!['all', 'only', 'except'].includes(mode)) errors.push('channelMode');
	const channelIds = ids(input?.channelIds, LIMITS.channels);
	if (!channelIds) errors.push('channelIds');
	if (mode === 'only' && channelIds && channelIds.length === 0) errors.push('channelIds');
	const excludedRoleIds = ids(input?.excludedRoleIds, LIMITS.roles);
	if (!excludedRoleIds) errors.push('excludedRoleIds');
	if (errors.length) return { ok: false, errors };
	const message = kind === 'message';
	return {
		ok: true,
		value: {
			kind,
			enabled: input?.enabled !== false,
			amount: input.amount,
			every: input.every,
			cooldownSeconds: message ? cooldown : 0,
			dailyCap: cap,
			minLength: message ? minLength : 0,
			skipAlone: !message && input?.skipAlone !== false,
			skipMuted: !message && input?.skipMuted !== false,
			channelMode: mode,
			channelIds: mode === 'all' ? [] : channelIds!,
			excludedRoleIds: excludedRoleIds!,
		},
	};
}

export type TokenSettings = {
	name: string;
	plural: string;
	emoji: string;
	description: string;
	enabled: boolean;
	/** Most one person can hold; null = no limit. */
	maxBalance: number | null;
	/** Where announcements go; null = nowhere. */
	announceChannelId: string | null;
	/** off | each award | only when a milestone is passed */
	announceMode: 'off' | 'every' | 'milestones';
	milestones: number[];
	announceText: string;
	/** Also tell the member in a DM when they earn (same text). */
	dmMember: boolean;
};

export const DEFAULT_ANNOUNCE_TEXT =
	'{user.mention} earned {amount} {token.emoji} and now has {balance} {token.plural}!';

export function checkToken(input: any): Checked<TokenSettings> {
	const errors: string[] = [];
	const text = (v: unknown, max: number) =>
		String(v ?? '')
			.trim()
			.slice(0, max + 1);
	const name = text(input?.name, LIMITS.name);
	if (!name || name.length > LIMITS.name) errors.push('name');
	const plural = text(input?.plural || name, LIMITS.name);
	if (!plural || plural.length > LIMITS.name) errors.push('plural');
	const emoji = text(input?.emoji, LIMITS.emoji);
	if (emoji.length > LIMITS.emoji) errors.push('emoji');
	const description = text(input?.description, LIMITS.description);
	if (description.length > LIMITS.description) errors.push('description');
	const max = input?.maxBalance ?? null;
	if (max !== null && !isInt(max, 1, LIMITS.maxBalance)) errors.push('maxBalance');
	const channel = input?.announceChannelId ? String(input.announceChannelId) : null;
	if (channel !== null && !SNOWFLAKE.test(channel)) errors.push('announceChannelId');
	const mode = input?.announceMode ?? 'off';
	if (!['off', 'every', 'milestones'].includes(mode)) errors.push('announceMode');
	if (mode !== 'off' && channel === null && !input?.dmMember) errors.push('announceChannelId');
	const rawMilestones = input?.milestones ?? [];
	if (
		!Array.isArray(rawMilestones) ||
		rawMilestones.length > LIMITS.milestones ||
		!rawMilestones.every((m: unknown) => isInt(m, 1, LIMITS.maxBalance))
	) {
		errors.push('milestones');
	}
	const announceText = String(input?.announceText ?? '').trim() || DEFAULT_ANNOUNCE_TEXT;
	if (announceText.length > LIMITS.announceText) errors.push('announceText');
	if (errors.length) return { ok: false, errors };
	return {
		ok: true,
		value: {
			name,
			plural,
			emoji,
			description,
			enabled: input?.enabled !== false,
			maxBalance: max,
			announceChannelId: channel,
			announceMode: mode,
			milestones: [...new Set<number>(rawMilestones)].sort((a, b) => a - b),
			announceText,
			dmMember: !!input?.dmMember,
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Announcements
// ---------------------------------------------------------------------------------------------

/** Should this award produce a message? (Mode, milestones; the caller handles where it goes.) */
export function shouldAnnounce(
	token: Pick<TokenSettings, 'announceMode' | 'milestones'>,
	before: number,
	after: number
): boolean {
	if (after <= before || token.announceMode === 'off') return false;
	if (token.announceMode === 'every') return true;
	return milestonesCrossed(before, after, token.milestones).length > 0;
}

export type AnnounceContext = {
	userId: string;
	userName: string;
	token: Pick<TokenSettings, 'name' | 'plural' | 'emoji'>;
	amount: number;
	balance: number;
	/** The milestone just passed, if any. */
	milestone?: number;
	/** Why: 'message', 'voice' or 'manual'. */
	reason: string;
};

/**
 * The text of an announcement, from the owner's template (the same {variables} and filters as
 * automations: {user.mention}, {user.name}, {token.name}, {token.plural}, {token.emoji}, {amount},
 * {balance}, {milestone}, {reason}). Mentions are written as `<@id>` and the message is always
 * sent with allowed_mentions limited to that one user, so a token name cannot ping anyone else.
 */
export function renderAnnouncement(template: string, c: AnnounceContext): string {
	const ctx = {
		user: { id: c.userId, name: c.userName, mention: `<@${c.userId}>` },
		token: { name: c.token.name, plural: c.token.plural, emoji: c.token.emoji },
		amount: c.amount,
		balance: c.balance,
		milestone: c.milestone ?? '',
		reason: c.reason,
	};
	return renderTemplate(template, ctx, (path, original) => {
		const v = lookup(ctx, path);
		return v === undefined || v === null ? original : String(v);
	}).slice(0, 2000);
}
