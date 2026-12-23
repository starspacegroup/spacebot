/**
 * Pure logic behind the automation editor: state normalisation, validation and
 * the plain-words summary ("When X happens, SpaceBot will Y").
 *
 * Nothing here touches the DOM, the database or Svelte, so it is shared by the
 * new and edit pages and is covered by unit and property tests. It never changes
 * what is stored: the editor still posts the same form fields the server has
 * always parsed (`trigger_events[]`, `action_type[]`, `action_config.<i>.<key>`,
 * `filter.<key>`); this module only decides what those fields hold.
 */

import { compileSafeRegex } from './safe-regex.js';
import { isValidZone, parseTimeWindows } from './time-windows.js';
import { parseUTCDate } from '../timezone.js';

export type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface EditorAction {
	type: string;
	config: Record<string, any>;
}

export interface FieldSchema {
	type?: string;
	label?: string;
	description?: string;
	required?: boolean;
	showWhen?: string;
	default?: any;
	max?: number;
	options?: any[];
	[key: string]: any;
}

export interface ActionTypeMeta {
	name?: string;
	description?: string;
	icon?: string;
	configSchema?: Record<string, FieldSchema>;
	[key: string]: any;
}

export interface FilterTypeMeta {
	type?: string;
	label?: string;
	description?: string;
	options?: any[];
	default?: any;
	applicableEvents?: string[];
	voiceOnly?: boolean;
	[key: string]: any;
}

export interface EventTypeMeta {
	category?: string;
	description?: string;
	icon?: string;
	[key: string]: any;
}

export interface EditorMeta {
	eventTypes: Record<string, EventTypeMeta>;
	actionTypes: Record<string, ActionTypeMeta>;
	filterTypes: Record<string, FilterTypeMeta>;
}

/** Looks an id up and returns its display name, or nothing when it is unknown. */
export interface NameLookup {
	channel?: (id: string) => string | undefined;
	role?: (id: string) => string | undefined;
	user?: (id: string) => string | undefined;
}

/** The three slash-command filters, edited together by one control. */
export const BOT_COMMAND_FILTER_KEYS = ['target_bot_id', 'command_name', 'command_result'] as const;

/** Filter value types that are lists of ids (or the "ALL" sentinel). */
const ID_LIST_FILTER_TYPES = new Set(['channel', 'role', 'user']);

/** Config field types that hold a comma separated list of ids. */
const ID_LIST_FIELD_TYPES = new Set(['channel_multi', 'roles']);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Same normalisation the server applies to a trigger event name. */
export function normalizeEventKey(value: unknown): string {
	if (value === undefined || value === null) return '';
	return String(value)
		.trim()
		.replace(/[\s-]+/g, '_')
		.toUpperCase();
}

/** Trim, normalise, drop blanks and duplicates (order preserved). */
export function normalizeTriggers(values: unknown): string[] {
	const list = Array.isArray(values) ? values : values ? [values] : [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const v of list) {
		const key = normalizeEventKey(v);
		if (key && !seen.has(key)) {
			seen.add(key);
			out.push(key);
		}
	}
	return out;
}

/** "a, b ,c" or ['a','b'] to ['a','b','c']. Blanks removed. */
export function toIdList(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	const parts = Array.isArray(value) ? value : String(value).split(',');
	return parts.map((p) => String(p).trim()).filter(Boolean);
}

export function isAllValue(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	const v = String(value).trim().toUpperCase();
	return v === 'ALL' || v === 'ANY';
}

function isBlank(value: unknown): boolean {
	if (value === undefined || value === null) return true;
	if (Array.isArray(value)) return value.length === 0;
	if (typeof value === 'string') return value.trim() === '';
	return false;
}

function lowerFirst(text: string): string {
	// "Member joined" -> "member joined", but leave "GitHub push" and "Our bot" alone.
	return /^[A-Z][a-z]+(\s|$)/.test(text) && !/^(Our|Discord|GitHub|SpaceBot)\b/.test(text)
		? text[0].toLowerCase() + text.slice(1)
		: text;
}

export function optionValues(field: { options?: any[] } | undefined) {
	return (field?.options ?? []).map((o) =>
		typeof o === 'object' && o !== null
			? { value: o.value, label: o.label ?? String(o.value) }
			: { value: o, label: String(o) }
	);
}

/** A config field is shown only when the boolean named by `showWhen` is on. */
export function isFieldVisible(field: FieldSchema, config: Record<string, any>): boolean {
	if (!field.showWhen) return true;
	const v = config?.[field.showWhen];
	return v === true || v === 'true';
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** Does a filter apply to an event type? Mirrors `filterAppliesToEvent` in db/automations. */
export function filterAppliesToEvent(
	filter: Pick<FilterTypeMeta, 'applicableEvents'>,
	eventType: string
): boolean {
	if (!filter.applicableEvents || !eventType) return true;
	for (const pattern of filter.applicableEvents) {
		if (pattern === '*') return true;
		if (pattern.endsWith('_')) {
			if (eventType.startsWith(pattern)) return true;
		} else if (eventType === pattern) {
			return true;
		}
	}
	return false;
}

/**
 * Filters the editor offers for the chosen triggers, in declaration order. The
 * slash-command trio is handled by its own control, and a VOICE_MOVE-only trigger
 * swaps the generic channel filters for from/to.
 */
export function availableFilterKeys(
	filterTypes: Record<string, FilterTypeMeta>,
	triggers: string[]
): string[] {
	if (triggers.length === 0) return [];
	const onlyVoiceMove = triggers.every((t) => t === 'VOICE_MOVE');
	const keys: string[] = [];
	for (const [key, info] of Object.entries(filterTypes)) {
		if ((BOT_COMMAND_FILTER_KEYS as readonly string[]).includes(key)) continue;
		if (onlyVoiceMove && (key === 'channel_id' || key === 'not_channel_id')) continue;
		if (triggers.some((t) => filterAppliesToEvent(info, t))) keys.push(key);
	}
	return keys;
}

export function hasBotCommandTrigger(triggers: string[]): boolean {
	return triggers.some((t) => t === 'SLASH_COMMAND_USE' || t === 'SLASH_COMMAND_RESPONSE');
}

/**
 * Stored `trigger_filters` to editor state: every value a string, nothing null.
 * A stored `any` on an id-list filter reads back as `ALL`, the sentinel the
 * pickers use. Blank values are kept: a template leaves `channel_id: ''` for the
 * admin to fill in, and the editor must show that as unfinished.
 */
export function normalizeStoredFilters(
	raw: unknown,
	filterTypes: Record<string, FilterTypeMeta> = {}
): Record<string, string> {
	let source: unknown = raw;
	if (typeof source === 'string') {
		try {
			source = JSON.parse(source);
		} catch {
			source = null;
		}
	}
	if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
		if (key === '__proto__' || value === undefined || value === null) continue;
		let text: string;
		if (Array.isArray(value)) text = value.join(',');
		else if (typeof value === 'object') text = JSON.stringify(value);
		else text = String(value);
		const info = filterTypes[key];
		const isIdList = ID_LIST_FILTER_TYPES.has(info?.type ?? '') || key === 'github_repo';
		if (isIdList && text.trim().toLowerCase() === 'any') text = 'ALL';
		out[key] = text;
	}
	return out;
}

/** Editor filters to what is posted: blanks dropped (the server drops them too). */
export function serializeFilters(filters: Record<string, unknown>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(filters ?? {})) {
		// `out.__proto__ = text` changes the prototype instead of adding a filter.
		if (key === '__proto__' || value === undefined || value === null) continue;
		const text = String(value);
		if (text.trim() === '') continue;
		out[key] = text;
	}
	return out;
}

/** Remove filters that no longer apply to any chosen trigger (they could never match). */
export function pruneInapplicableFilters(
	filters: Record<string, string>,
	filterTypes: Record<string, FilterTypeMeta>,
	triggers: string[]
): Record<string, string> {
	const allowed = new Set([
		...availableFilterKeys(filterTypes, triggers),
		...BOT_COMMAND_FILTER_KEYS,
	]);
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(filters)) {
		if (allowed.has(key) || !(key in filterTypes)) out[key] = value;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Give an action's config a value for every schema key, in the shape the
 * widgets expect. Unknown keys are kept untouched so nothing stored is lost.
 *
 * - `specific:<id>` on a user_source splits into `specific_user` + `<key>_specific_id`
 * - lists of ids (templates store `role_ids: []`) become comma separated strings
 * - booleans become real booleans; a missing one reads as its default
 * - a select with no value takes its default, else its first option
 */
export function initActionConfig(
	config: Record<string, any> | null | undefined,
	schema: Record<string, FieldSchema> = {}
): Record<string, any> {
	const out: Record<string, any> = { ...(config ?? {}) };
	for (const [key, field] of Object.entries(schema)) {
		const current = out[key];
		const missing = current === undefined || current === null || current === '';
		switch (field.type) {
			case 'user_source':
				if (typeof current === 'string' && current.startsWith('specific:')) {
					out[key] = 'specific_user';
					out[`${key}_specific_id`] = current.slice('specific:'.length);
				} else if (missing) {
					out[key] = '';
				}
				break;
			case 'boolean':
				out[key] =
					current === true || current === 'true' || (missing && field.default === true);
				break;
			case 'select': {
				if (missing) {
					const first = optionValues(field)[0]?.value;
					out[key] = field.default ?? first ?? '';
				}
				break;
			}
			case 'channel_multi':
			case 'roles':
				out[key] = Array.isArray(current) ? toIdList(current).join(',') : (current ?? '');
				if (missing && field.default !== undefined && !Array.isArray(field.default))
					out[key] = field.default;
				break;
			case 'color_rules':
				// Arrays and JSON strings are both read by the rules editor.
				if (current === undefined || current === null) out[key] = [];
				break;
			case 'button_rows':
				if (current === undefined || current === null || current === '') out[key] = [];
				break;
			default:
				if (current === undefined || current === null) out[key] = '';
				else if (typeof current === 'object' && field.type !== 'json') out[key] = current;
		}
	}
	return out;
}

/** Build the actions the editor shows from a stored automation (new or legacy shape). */
export function parseStoredActions(
	automation: {
		actions?: unknown;
		action_type?: unknown;
		action_config?: unknown;
	} | null,
	actionTypes: Record<string, ActionTypeMeta>
): EditorAction[] {
	if (!automation) return [];
	const make = (type: unknown, config: unknown): EditorAction => {
		const t = String(type ?? '');
		return {
			type: t,
			config: initActionConfig(
				config && typeof config === 'object' ? (config as Record<string, any>) : {},
				actionTypes[t]?.configSchema
			),
		};
	};
	if (Array.isArray(automation.actions)) {
		return automation.actions.map((a: any) => make(a?.type, a?.config));
	}
	const legacy = String(automation.action_type ?? '');
	if (legacy && legacy !== 'NONE' && legacy !== 'MULTIPLE') {
		return [make(legacy, automation.action_config)];
	}
	return [];
}

/** The text posted for a user_source field: the source, or `specific:<id>`. */
export function userSourceValue(config: Record<string, any>, key: string): string {
	const v = config?.[key];
	if (v === 'specific_user') return `specific:${config?.[`${key}_specific_id`] ?? ''}`;
	return v ? String(v) : '';
}

/** Switching an action's type keeps compatible values and drops the rest. */
export function changeActionType(
	action: EditorAction,
	newType: string,
	actionTypes: Record<string, ActionTypeMeta>
): EditorAction {
	const schema = actionTypes[newType]?.configSchema ?? {};
	const kept: Record<string, any> = {};
	for (const key of Object.keys(schema)) {
		if (action.config[key] !== undefined) kept[key] = action.config[key];
		if (action.config[`${key}_specific_id`] !== undefined)
			kept[`${key}_specific_id`] = action.config[`${key}_specific_id`];
	}
	return { type: newType, config: initActionConfig(kept, schema) };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface Issue {
	/** `name`, `triggers`, `actions`, `actions.<i>.type`, `actions.<i>.<key>`, `filters.<key>` */
	path: string;
	severity: 'error' | 'warning';
	message: string;
}

export interface EditorState {
	name: string;
	description?: string;
	triggers: string[];
	filters: Record<string, string>;
	actions: EditorAction[];
}

function numberIssue(
	value: unknown,
	field: FieldSchema,
	tr: Translate,
	allowRef: boolean
): string | null {
	if (isBlank(value)) return null;
	const text = String(value).trim();
	if (allowRef && text.includes('{')) return null;
	const n = Number(text);
	if (!Number.isFinite(n)) return tr('automations.v.number');
	if (n < 0) return tr('automations.v.nonNegative');
	if (typeof field.max === 'number' && n > field.max)
		return tr('automations.v.max', { max: field.max });
	return null;
}

/** Everything that stops a save (errors) or deserves a second look (warnings). */
export function validateAutomation(state: EditorState, meta: EditorMeta, tr: Translate): Issue[] {
	const issues: Issue[] = [];
	const error = (path: string, message: string) =>
		issues.push({ path, severity: 'error', message });
	const warn = (path: string, message: string) =>
		issues.push({ path, severity: 'warning', message });

	if (!state.name || state.name.trim() === '') error('name', tr('automations.v.nameRequired'));

	const triggers = normalizeTriggers(state.triggers);
	if (triggers.length === 0) error('triggers', tr('automations.v.triggerRequired'));
	for (const t of triggers) {
		if (!meta.eventTypes[t]) warn('triggers', tr('automations.v.unknownEvent', { event: t }));
	}

	// Filters
	const filterKeys = Object.keys(state.filters ?? {});
	for (const key of filterKeys) {
		const info = meta.filterTypes[key];
		const value = state.filters[key];
		const path = `filters.${key}`;
		if (!info) continue;
		const type = info.type ?? 'text';
		if (type === 'select' || type === 'bot_selector' || type === 'command_selector') continue;
		if (isBlank(value)) {
			if (type === 'time_windows') error(path, tr('automations.v.windowRequired'));
			else if (ID_LIST_FILTER_TYPES.has(type) || key === 'github_repo')
				error(path, tr('automations.v.pickRequired'));
			else error(path, tr('automations.v.valueRequired'));
			continue;
		}
		if (type === 'number') {
			const n = Number(value);
			if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n))
				error(path, tr('automations.v.wholeNumber'));
		}
		if (key === 'content_regex' && !compileSafeRegex(value))
			error(path, tr('automations.v.regex'));
		if (type === 'time_windows') {
			const parsed = parseTimeWindows(value);
			if (!parsed || parsed.windows.length === 0)
				error(path, tr('automations.v.windowRequired'));
			else if (parsed.timezone && !isValidZone(parsed.timezone))
				error(path, tr('automations.v.timezone'));
		}
	}
	const minAge = Number(state.filters?.min_account_age_days);
	const maxAge = Number(state.filters?.max_account_age_days);
	if (
		!isBlank(state.filters?.min_account_age_days) &&
		!isBlank(state.filters?.max_account_age_days) &&
		Number.isFinite(minAge) &&
		Number.isFinite(maxAge) &&
		minAge > maxAge
	) {
		error('filters.max_account_age_days', tr('automations.v.ageRange'));
	}
	if (state.filters?.own_bot_messages === 'include') {
		warn('filters.own_bot_messages', tr('automations.v.loopRisk'));
	}

	// Actions
	if (!state.actions || state.actions.length === 0) {
		error('actions', tr('automations.v.actionRequired'));
	}
	(state.actions ?? []).forEach((action, i) => {
		const base = `actions.${i}`;
		if (!action.type) {
			error(`${base}.type`, tr('automations.v.actionTypeRequired'));
			return;
		}
		const meta_ = meta.actionTypes[action.type];
		if (!meta_) {
			warn(`${base}.type`, tr('automations.v.unknownAction', { action: action.type }));
			return;
		}
		const schema = meta_.configSchema ?? {};
		for (const [key, field] of Object.entries(schema)) {
			if (!isFieldVisible(field, action.config)) continue;
			const value = action.config[key];
			const path = `${base}.${key}`;
			switch (field.type) {
				case 'boolean':
				case 'color':
				case 'color_rules':
				case 'button_rows':
					break;
				case 'user_source':
					if (field.required && isBlank(value))
						error(path, tr('automations.v.pickRequired'));
					else if (
						value === 'specific_user' &&
						isBlank(action.config[`${key}_specific_id`])
					)
						error(path, tr('automations.v.memberRequired'));
					break;
				case 'number':
				case 'number_source': {
					if (field.required && isBlank(value)) {
						error(path, tr('automations.v.valueRequired'));
						break;
					}
					const msg = numberIssue(value, field, tr, field.type === 'number_source');
					if (msg) error(path, msg);
					break;
				}
				case 'json':
					if (field.required && isBlank(value))
						error(path, tr('automations.v.valueRequired'));
					else if (!isBlank(value)) {
						try {
							JSON.parse(String(value));
						} catch {
							error(path, tr('automations.v.json'));
						}
					}
					break;
				default:
					if (field.required && isBlank(value)) {
						error(
							path,
							ID_LIST_FIELD_TYPES.has(field.type ?? '') ||
								['channel', 'role', 'select', 'webhook', 'emoji'].includes(
									field.type ?? ''
								)
								? tr('automations.v.pickRequired')
								: tr('automations.v.valueRequired')
						);
					}
			}
		}
		// A channel left blank while the message goes to "a specific channel".
		if (
			schema.channel_source &&
			schema.channel_id?.type === 'channel' &&
			!schema.channel_id.required &&
			['', undefined, 'configured'].includes(action.config.channel_source) &&
			isBlank(action.config.channel_id)
		) {
			warn(`${base}.channel_id`, tr('automations.v.channelMissing'));
		}
		if (
			['KICK_MEMBER', 'BAN_MEMBER', 'TIMEOUT_MEMBER'].includes(action.type) &&
			Object.keys(serializeFilters(state.filters ?? {})).length === 0
		) {
			warn(`${base}.type`, tr('automations.v.noConditionsPunish'));
		}
	});

	return issues;
}

export function hasErrors(issues: Issue[]): boolean {
	return issues.some((i) => i.severity === 'error');
}

// ---------------------------------------------------------------------------
// Plain-words summary
// ---------------------------------------------------------------------------

export interface Summary {
	/** One phrase per trigger event. */
	when: string[];
	/** One phrase per active condition. */
	conditions: string[];
	/** One phrase per action, in order. */
	actions: string[];
	/** The whole thing as a sentence. */
	sentence: string;
	/** True while there is not yet a trigger and an action. */
	incomplete: boolean;
}

/** "a", "a or b", "a, b or c" (word is the translated "or"/"and"). */
export function joinList(items: string[], word: string): string {
	if (items.length <= 1) return items.join('');
	return `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}`;
}

function namesFor(
	value: unknown,
	lookup: ((id: string) => string | undefined) | undefined,
	prefix: string,
	tr: Translate,
	word: 'or' | 'and'
): string | null {
	const ids = toIdList(value);
	if (ids.length === 0) return null;
	if (ids.some(isAllValue)) return null;
	const names = ids.map((id) => {
		const n = lookup?.(id);
		return n ? `${prefix}${n}` : null;
	});
	const known = names.filter((n): n is string => !!n);
	// Names not loaded yet (or the channel/role is gone): say how many instead.
	if (known.length === 0)
		return tr(prefix === '#' ? 'automations.sum.nChannels' : 'automations.sum.nChosen', {
			count: ids.length,
		});
	const unknown = ids.length - known.length;
	const shown = known.slice(0, 3);
	const extra = known.length - shown.length + unknown;
	const parts = [...shown];
	if (extra > 0) parts.push(tr('automations.sum.more', { count: extra }));
	return joinList(parts, tr(word === 'or' ? 'automations.or' : 'automations.and'));
}

function userSourcePhrase(value: unknown, names: NameLookup, tr: Translate): string {
	const v = String(value ?? '');
	if (v === 'actor') return tr('automations.sum.userActor');
	if (v === 'target') return tr('automations.sum.userTarget');
	if (v.startsWith('specific:') || v === 'specific_user') {
		const id = v.startsWith('specific:') ? v.slice(9) : '';
		const name = id ? names.user?.(id) : undefined;
		return name ? `@${name}` : tr('automations.sum.userSpecific');
	}
	return tr('automations.sum.userUnset');
}

function describeTimeWindows(value: string, tr: Translate): string | null {
	const parsed = parseTimeWindows(value);
	if (!parsed || parsed.windows.length === 0) return null;
	const parts = parsed.windows.map((w) => {
		const days =
			w.days && w.days.length > 0
				? w.days.map((d) => tr(`automations.day.${d}`)).join(', ')
				: tr('automations.sum.everyDay');
		return tr('automations.sum.window', { days, start: w.start, end: w.end });
	});
	const list = joinList(parts, tr('automations.or'));
	return parsed.mode === 'exclude'
		? tr('automations.cond.timeExclude', { windows: list })
		: tr('automations.cond.timeInclude', { windows: list });
}

function conditionPhrase(
	key: string,
	value: string,
	meta: EditorMeta,
	names: NameLookup,
	tr: Translate
): string | null {
	if (isBlank(value)) return null;
	const v = value.trim();
	const channels = () => namesFor(v, names.channel, '#', tr, 'or');
	const roles = () => namesFor(v, names.role, '@', tr, 'or');
	const users = () => {
		const ids = toIdList(v);
		if (ids.some(isAllValue)) return null;
		const resolved = namesFor(v, names.user, '@', tr, 'or');
		return resolved ?? tr('automations.sum.members', { count: ids.length });
	};
	switch (key) {
		case 'channel_id': {
			const c = channels();
			return c ? tr('automations.cond.channel_id', { value: c }) : null;
		}
		case 'not_channel_id': {
			const c = channels();
			return c ? tr('automations.cond.not_channel_id', { value: c }) : null;
		}
		case 'voice_from_channel_id': {
			const c = channels();
			return c ? tr('automations.cond.voice_from', { value: c }) : null;
		}
		case 'voice_to_channel_id': {
			const c = channels();
			return c ? tr('automations.cond.voice_to', { value: c }) : null;
		}
		case 'actor_has_role':
		case 'actor_missing_role':
		case 'target_has_role': {
			const r = roles() ?? (isAllValue(v) ? null : tr('automations.sum.someRole'));
			return r ? tr(`automations.cond.${key}`, { value: r }) : null;
		}
		case 'actor_id':
		case 'not_actor_id': {
			const u = users();
			return u ? tr(`automations.cond.${key}`, { value: u }) : null;
		}
		case 'time_windows':
			return describeTimeWindows(v, tr);
		case 'content_contains':
		case 'content_regex':
		case 'embed_contains':
		case 'github_branch':
		case 'github_repo':
		case 'button_custom_id':
		case 'inbound_webhook':
			if (key === 'github_repo' && isAllValue(v)) return null;
			return tr(`automations.cond.${key}`, { value: v });
		case 'own_bot_messages':
			return v === 'include' ? tr('automations.cond.own_bot_include') : null;
		case 'bot_filter':
			return v === 'only_bots'
				? tr('automations.cond.only_bots')
				: v === 'only_humans'
					? tr('automations.cond.only_humans')
					: null;
		case 'min_account_age_days':
		case 'max_account_age_days':
		case 'min_users':
		case 'rearm_below':
		case 'cooldown_minutes':
			return tr(`automations.cond.${key}`, { value: v });
		default: {
			const info = meta.filterTypes[key];
			if (!info) return `${key}: ${v}`;
			if (info.type === 'select') {
				const def = String(info.default ?? 'any');
				if (v === def || isAllValue(v)) return null;
				const label = optionValues(info).find((o) => String(o.value) === v)?.label ?? v;
				return `${info.label ?? key}: ${label}`;
			}
			if (isAllValue(v)) return null;
			return `${info.label ?? key}: ${v}`;
		}
	}
}

function actionPhrase(
	action: EditorAction,
	meta: EditorMeta,
	names: NameLookup,
	tr: Translate
): string {
	const info = meta.actionTypes[action.type];
	if (!action.type) return tr('automations.sum.pickAction');
	const c = action.config ?? {};
	const channelName = () => {
		const n = namesFor(c.channel_id, names.channel, '#', tr, 'and');
		return n ?? tr('automations.sum.channelUnset');
	};
	const roleNames = () =>
		namesFor(c.role_ids, names.role, '@', tr, 'and') ?? tr('automations.sum.rolesUnset');
	const user = () => userSourcePhrase(userSourceValue(c, 'target_user'), names, tr);
	switch (action.type) {
		case 'SEND_MESSAGE':
		case 'SEND_MESSAGE_WITH_BUTTONS':
			return c.channel_source === 'trigger'
				? tr('automations.act.messageHere')
				: tr('automations.act.message', { channel: channelName() });
		case 'SEND_DM':
			return tr('automations.act.dm', { user: user() });
		case 'ADD_ROLE':
			return tr('automations.act.addRole', { roles: roleNames(), user: user() });
		case 'REMOVE_ROLE':
			return tr('automations.act.removeRole', { roles: roleNames(), user: user() });
		case 'KICK_MEMBER':
			return tr('automations.act.kick', { user: user() });
		case 'BAN_MEMBER':
			return tr('automations.act.ban', { user: user() });
		case 'TIMEOUT_MEMBER':
			return tr('automations.act.timeout', {
				user: user(),
				minutes: isBlank(c.duration_minutes) ? '?' : String(c.duration_minutes),
			});
		case 'LOG_TO_CHANNEL':
			return tr('automations.act.log', { channel: channelName() });
		case 'ADD_REACTION':
			return tr('automations.act.react');
		default: {
			const label = (info?.name ?? action.type).toString();
			const detailChannel = namesFor(
				c.channel_id ?? c.channel_ids,
				names.channel,
				'#',
				tr,
				'and'
			);
			return detailChannel
				? tr('automations.act.generic', { name: label, detail: detailChannel })
				: label;
		}
	}
}

export function summarize(
	state: EditorState & { bot?: { bot?: string; command?: string; result?: string } },
	meta: EditorMeta,
	names: NameLookup,
	tr: Translate
): Summary {
	const triggers = normalizeTriggers(state.triggers);
	const when = triggers.map((t) => {
		const d = meta.eventTypes[t]?.description;
		return d ? lowerFirst(d) : t.toLowerCase().replace(/_/g, ' ');
	});

	const conditions: string[] = [];
	for (const [key, value] of Object.entries(state.filters ?? {})) {
		if ((BOT_COMMAND_FILTER_KEYS as readonly string[]).includes(key)) continue;
		const p = conditionPhrase(key, String(value ?? ''), meta, names, tr);
		if (p) conditions.push(p);
	}
	if (state.bot?.bot) {
		conditions.push(
			state.bot.command
				? tr('automations.cond.botCommand', {
						bot: state.bot.bot,
						command: state.bot.command,
					})
				: tr('automations.cond.bot', { bot: state.bot.bot })
		);
		if (state.bot.result === 'success') conditions.push(tr('automations.cond.botSuccess'));
		else if (state.bot.result === 'failure') conditions.push(tr('automations.cond.botFailure'));
	}

	const actions = (state.actions ?? []).map((a) => actionPhrase(a, meta, names, tr));
	const incomplete = when.length === 0 || actions.length === 0;

	const or = tr('automations.or');
	const and = tr('automations.and');
	const whenText =
		when.length === 0
			? tr('automations.sum.noTrigger')
			: when.length > 3
				? tr('automations.sum.manyEvents', { count: when.length })
				: joinList(when, or);
	const ifText =
		conditions.length > 0
			? tr('automations.sum.if', { conditions: joinList(conditions, and) })
			: '';
	const thenText =
		actions.length === 0
			? tr('automations.sum.noAction')
			: tr('automations.sum.then', { actions: actions.join(tr('automations.sum.thenSep')) });
	const sentence = tr('automations.sum.sentence', {
		when: whenText,
		if: ifText,
		then: thenText,
	});

	return { when, conditions, actions, sentence, incomplete };
}

/** Build the name lookup from the lists the editor already loads. */
export function nameLookup(
	channels: Array<{ id: string; name?: string }> | null | undefined,
	roles: Array<{ id: string; name?: string }> | null | undefined,
	users: Record<string, string> = {}
): NameLookup {
	const c = new Map((channels ?? []).map((x) => [String(x.id), x.name]));
	const r = new Map((roles ?? []).map((x) => [String(x.id), x.name]));
	return {
		channel: (id) => c.get(id) || undefined,
		role: (id) => r.get(id) || undefined,
		user: (id) => users[id] || undefined,
	};
}

/**
 * "just now", "5m ago", "3h ago", "2d ago", or the calendar date after a week.
 * Returns null when there is no date at all (never ran). A date in the future
 * reads as "just now" rather than a negative age.
 */
export function relativeTime(
	value: string | null | undefined,
	now: Date,
	tr: Translate
): string | null {
	if (!value) return null;
	const date = parseUTCDate(value);
	if (!date || Number.isNaN(date.getTime())) return null;
	const secs = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
	const mins = Math.floor(secs / 60);
	const hours = Math.floor(mins / 60);
	const days = Math.floor(hours / 24);
	if (secs < 60) return tr('automations.time.now');
	if (mins < 60) return tr('automations.time.m', { count: mins });
	if (hours < 24) return tr('automations.time.h', { count: hours });
	if (days < 7) return tr('automations.time.d', { count: days });
	return date.toISOString().slice(0, 10);
}
