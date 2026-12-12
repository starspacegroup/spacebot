import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { t } from '../lib/i18n.js';
import { en } from '../lib/i18n/en.js';
import { es } from '../lib/i18n/es.js';
import {
	ACTION_TYPES,
	FILTER_TYPES,
	filterAppliesToEvent as dbFilterAppliesToEvent,
} from '../lib/db/automations.js';
import { DISCORD_EVENT_TYPES } from '../lib/discord/event-metadata.js';
import { AUTOMATION_TEMPLATES } from '../lib/automation/templates.js';
import {
	availableFilterKeys,
	changeActionType,
	filterAppliesToEvent,
	hasErrors,
	initActionConfig,
	joinList,
	nameLookup,
	normalizeStoredFilters,
	normalizeTriggers,
	parseStoredActions,
	pruneInapplicableFilters,
	relativeTime,
	serializeFilters,
	summarize,
	toIdList,
	userSourceValue,
	validateAutomation,
	type EditorMeta,
} from '../lib/automation/editor.js';

const tr = (key: string, params?: Record<string, string | number>) => t('en', key, params);
const meta: EditorMeta = {
	eventTypes: DISCORD_EVENT_TYPES as any,
	actionTypes: ACTION_TYPES as any,
	filterTypes: FILTER_TYPES as any,
};
const noNames = nameLookup([], []);
const eventKeys = Object.keys(DISCORD_EVENT_TYPES);
const filterKeys = Object.keys(FILTER_TYPES);
const actionKeys = Object.keys(ACTION_TYPES);

describe('normalizeTriggers', () => {
	it('matches the server: trimmed, upper snake case, no blanks or duplicates', () => {
		expect(
			normalizeTriggers([' member join ', 'MEMBER-JOIN', '', null, 'message_create'])
		).toEqual(['MEMBER_JOIN', 'MESSAGE_CREATE']);
		expect(normalizeTriggers('voice join')).toEqual(['VOICE_JOIN']);
		expect(normalizeTriggers(undefined)).toEqual([]);
	});

	it('is idempotent and never yields duplicates or blanks', () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(fc.string(), fc.constantFrom(...eventKeys))), (list) => {
				const once = normalizeTriggers(list);
				expect(normalizeTriggers(once)).toEqual(once);
				expect(new Set(once).size).toBe(once.length);
				expect(once.every((x) => x !== '' && x === x.toUpperCase())).toBe(true);
			})
		);
	});
});

describe('toIdList', () => {
	it('splits, trims and drops blanks for strings and arrays alike', () => {
		expect(toIdList(' a, b ,,c')).toEqual(['a', 'b', 'c']);
		expect(toIdList(['1', ' 2 ', ''])).toEqual(['1', '2']);
		expect(toIdList(null)).toEqual([]);
	});

	it('round-trips ids without commas or spaces', () => {
		fc.assert(
			fc.property(fc.array(fc.stringMatching(/^[0-9]{1,20}$/)), (ids) => {
				expect(toIdList(ids.join(','))).toEqual(ids);
			})
		);
	});
});

describe('filters', () => {
	it('reads stored filters as strings, keeps blanks, maps any to ALL on id lists', () => {
		const out = normalizeStoredFilters(
			{
				channel_id: '',
				actor_has_role: 'any',
				github_repo: 'Any',
				min_users: 4,
				x: null,
				arr: ['1', '2'],
				time_windows: { windows: [] },
			},
			FILTER_TYPES as any
		);
		expect(out).toEqual({
			channel_id: '',
			actor_has_role: 'ALL',
			github_repo: 'ALL',
			min_users: '4',
			arr: '1,2',
			time_windows: '{"windows":[]}',
		});
		expect(normalizeStoredFilters(null)).toEqual({});
		expect(normalizeStoredFilters('not json')).toEqual({});
		expect(normalizeStoredFilters('{"a":"b"}')).toEqual({ a: 'b' });
	});

	it('serializeFilters never lets a key change the prototype', () => {
		const f = JSON.parse('{"__proto__":"!","a":"b"}');
		const out = serializeFilters(f);
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(out).toEqual({ a: 'b' });
	});

	it('serializeFilters only drops blanks and is idempotent', () => {
		fc.assert(
			fc.property(
				fc.dictionary(
					fc.string({ minLength: 1 }).filter((k) => k !== '__proto__'),
					fc.string()
				),
				(f) => {
					const out = serializeFilters(f);
					expect(serializeFilters(out)).toEqual(out);
					for (const [k, v] of Object.entries(out)) {
						expect(v.trim()).not.toBe('');
						expect(f[k]).toBe(v);
					}
					for (const [k, v] of Object.entries(f)) {
						if (v.trim() !== '') expect(out[k]).toBe(v);
					}
				}
			)
		);
	});

	it('applicability agrees with the server implementation', () => {
		for (const key of filterKeys) {
			for (const ev of eventKeys) {
				expect(filterAppliesToEvent(FILTER_TYPES[key] as any, ev)).toBe(
					dbFilterAppliesToEvent(FILTER_TYPES[key], ev)
				);
			}
		}
	});

	it('offers nothing without a trigger, never the bot trio, and only applicable filters', () => {
		expect(availableFilterKeys(FILTER_TYPES as any, [])).toEqual([]);
		fc.assert(
			fc.property(fc.subarray(eventKeys, { minLength: 1, maxLength: 4 }), (events) => {
				const keys = availableFilterKeys(FILTER_TYPES as any, events);
				for (const k of keys) {
					expect(['target_bot_id', 'command_name', 'command_result']).not.toContain(k);
					expect(
						events.some((e) => dbFilterAppliesToEvent((FILTER_TYPES as any)[k], e))
					).toBe(true);
				}
			})
		);
	});

	it('VOICE_MOVE alone swaps the generic channel filters for from/to', () => {
		const keys = availableFilterKeys(FILTER_TYPES as any, ['VOICE_MOVE']);
		expect(keys).not.toContain('channel_id');
		expect(keys).toContain('voice_from_channel_id');
	});

	it('pruning only removes filters that apply to no chosen trigger', () => {
		const pruned = pruneInapplicableFilters(
			{ channel_id: '1', min_account_age_days: '3', custom_unknown: 'x' },
			FILTER_TYPES as any,
			['MEMBER_JOIN']
		);
		expect(pruned).toEqual({ min_account_age_days: '3', custom_unknown: 'x' });
	});
});

describe('actions', () => {
	it('splits specific:<id> and posts it back unchanged', () => {
		const cfg = initActionConfig(
			{ target_user: 'specific:123456789012345678', content: 'hi' },
			ACTION_TYPES.SEND_DM.configSchema as any
		);
		expect(cfg.target_user).toBe('specific_user');
		expect(cfg.target_user_specific_id).toBe('123456789012345678');
		expect(userSourceValue(cfg, 'target_user')).toBe('specific:123456789012345678');
		expect(cfg.content).toBe('hi');
	});

	it('turns template id arrays into the comma strings the pickers need', () => {
		const cfg = initActionConfig(
			{ role_ids: ['1', '2'] },
			ACTION_TYPES.ADD_ROLE.configSchema as any
		);
		expect(cfg.role_ids).toBe('1,2');
		expect(
			initActionConfig({ role_ids: [] }, ACTION_TYPES.ADD_ROLE.configSchema as any).role_ids
		).toBe('');
	});

	it('fills defaults without overwriting stored values or dropping unknown keys', () => {
		const cfg = initActionConfig(
			{ embed: 'true', mystery: { a: 1 }, channel_id: '55' },
			ACTION_TYPES.SEND_MESSAGE.configSchema as any
		);
		expect(cfg.embed).toBe(true);
		expect(cfg.ephemeral).toBe(false);
		expect(cfg.channel_source).toBe('configured');
		expect(cfg.channel_id).toBe('55');
		expect(cfg.mystery).toEqual({ a: 1 });
	});

	it('is idempotent for every action type and survives garbage config', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...actionKeys),
				fc.dictionary(
					fc.string(),
					fc.oneof(
						fc.string(),
						fc.integer(),
						fc.boolean(),
						fc.constant(null),
						fc.array(fc.string())
					)
				),
				(type, config) => {
					const schema = (ACTION_TYPES as any)[type].configSchema;
					const once = initActionConfig(config, schema);
					expect(initActionConfig(once, schema)).toEqual(once);
				}
			)
		);
	});

	it('reads both stored shapes, and every template round-trips', () => {
		expect(parseStoredActions(null, ACTION_TYPES as any)).toEqual([]);
		expect(
			parseStoredActions({ action_type: 'MULTIPLE', action_config: {} }, ACTION_TYPES as any)
		).toEqual([]);
		const legacy = parseStoredActions(
			{ action_type: 'LOG_TO_CHANNEL', action_config: { channel_id: '9' } },
			ACTION_TYPES as any
		);
		expect(legacy[0].type).toBe('LOG_TO_CHANNEL');
		for (const tpl of AUTOMATION_TEMPLATES) {
			const parsed = parseStoredActions({ actions: tpl.actions }, ACTION_TYPES as any);
			expect(parsed.map((a) => a.type)).toEqual(tpl.actions.map((a) => a.type));
		}
	});

	it('changing type keeps only values the new schema knows', () => {
		const next = changeActionType(
			{ type: 'KICK_MEMBER', config: { target_user: 'actor', reason: 'spam' } },
			'BAN_MEMBER',
			ACTION_TYPES as any
		);
		expect(next.type).toBe('BAN_MEMBER');
		expect(next.config.target_user).toBe('actor');
		expect(next.config.reason).toBe('spam');
		const toLog = changeActionType(next, 'LOG_TO_CHANNEL', ACTION_TYPES as any);
		expect(toLog.config.reason).toBeUndefined();
		expect(toLog.config.target_user).toBeUndefined();
	});
});

describe('validateAutomation', () => {
	const good = {
		name: 'Welcome',
		triggers: ['MEMBER_JOIN'],
		filters: {} as Record<string, string>,
		actions: [
			{
				type: 'SEND_DM',
				config: initActionConfig(
					{ target_user: 'actor', content: 'hi' },
					ACTION_TYPES.SEND_DM.configSchema as any
				),
			},
		],
	};
	const paths = (s: typeof good) =>
		validateAutomation(s, meta, tr)
			.filter((i) => i.severity === 'error')
			.map((i) => i.path);

	it('accepts a complete automation', () => {
		expect(hasErrors(validateAutomation(good, meta, tr))).toBe(false);
	});

	it('requires a name, a trigger and an action', () => {
		expect(paths({ ...good, name: '   ' })).toContain('name');
		expect(paths({ ...good, triggers: [] })).toContain('triggers');
		expect(paths({ ...good, actions: [] })).toContain('actions');
		expect(paths({ ...good, actions: [{ type: '', config: {} }] })).toContain('actions.0.type');
	});

	it('requires required fields only while they are visible', () => {
		const noContent = {
			...good,
			actions: [{ type: 'SEND_DM', config: { ...good.actions[0].config, content: '' } }],
		};
		expect(paths(noContent)).toContain('actions.0.content');
		const ban = {
			...good,
			actions: [{ type: 'ADD_ROLE', config: { target_user: 'actor', role_ids: '' } }],
		};
		expect(paths(ban)).toContain('actions.0.role_ids');
		const specific = {
			...good,
			actions: [
				{
					type: 'KICK_MEMBER',
					config: { target_user: 'specific_user', target_user_specific_id: '' },
				},
			],
		};
		expect(paths(specific)).toContain('actions.0.target_user');
	});

	it('flags blank conditions (a template leaves channel_id empty) and bad values', () => {
		expect(
			paths({ ...good, triggers: ['MESSAGE_CREATE'], filters: { channel_id: '' } })
		).toContain('filters.channel_id');
		expect(
			paths({ ...good, triggers: ['MESSAGE_CREATE'], filters: { content_regex: '(?=a)b' } })
		).toContain('filters.content_regex');
		expect(paths({ ...good, filters: { min_account_age_days: '-1' } })).toContain(
			'filters.min_account_age_days'
		);
		expect(
			paths({ ...good, filters: { min_account_age_days: '9', max_account_age_days: '3' } })
		).toContain('filters.max_account_age_days');
		expect(paths({ ...good, filters: { time_windows: '' } })).toContain('filters.time_windows');
		expect(
			paths({
				...good,
				filters: {
					time_windows: JSON.stringify({ windows: [{ start: '08:00', end: '09:00' }] }),
				},
			})
		).not.toContain('filters.time_windows');
	});

	it('warns, but does not block, on a message with no channel or an own-bot loop', () => {
		const issues = validateAutomation(
			{
				...good,
				triggers: ['MESSAGE_CREATE'],
				filters: { own_bot_messages: 'include' },
				actions: [
					{
						type: 'SEND_MESSAGE',
						config: initActionConfig(
							{ content: 'x' },
							ACTION_TYPES.SEND_MESSAGE.configSchema as any
						),
					},
				],
			},
			meta,
			tr
		);
		expect(issues.map((i) => i.path)).toEqual(
			expect.arrayContaining(['filters.own_bot_messages', 'actions.0.channel_id'])
		);
		expect(hasErrors(issues)).toBe(false);
	});

	it('property: every error and warning has a path and a message, for any input', () => {
		fc.assert(
			fc.property(
				fc.string(),
				fc.array(fc.oneof(fc.constantFrom(...eventKeys), fc.string())),
				fc.dictionary(fc.constantFrom(...filterKeys), fc.string()),
				fc.array(
					fc.record({
						type: fc.oneof(fc.constantFrom(...actionKeys), fc.constant('')),
						config: fc.dictionary(
							fc.string(),
							fc.oneof(fc.string(), fc.integer(), fc.boolean())
						),
					}),
					{ maxLength: 4 }
				),
				(name, triggers, filters, actions) => {
					const issues = validateAutomation(
						{ name, triggers, filters, actions },
						meta,
						tr
					);
					for (const i of issues) {
						expect(i.path).not.toBe('');
						expect(i.message).not.toBe('');
						expect(i.message).not.toMatch(/^automations\./);
					}
					// Rule: blocking exactly when something required is missing.
					if (
						name.trim() === '' ||
						normalizeTriggers(triggers).length === 0 ||
						actions.length === 0
					) {
						expect(hasErrors(issues)).toBe(true);
					}
				}
			)
		);
	});
});

describe('summarize', () => {
	const base = {
		name: 'x',
		triggers: ['MEMBER_JOIN'],
		filters: {},
		actions: [
			{
				type: 'SEND_MESSAGE',
				config: { channel_source: 'configured', channel_id: '10', content: 'hi' },
			},
		],
	};
	const names = nameLookup([{ id: '10', name: 'welcome' }], [{ id: '20', name: 'Member' }]);

	it('writes the sentence in plain words with names, not ids', () => {
		const s = summarize(base, meta, names, tr);
		expect(s.sentence).toBe(
			'When member joined the server, SpaceBot will send a message in #welcome.'
		);
		expect(s.incomplete).toBe(false);
	});

	it('adds conditions and several actions in order', () => {
		const s = summarize(
			{
				...base,
				filters: { min_account_age_days: '3', actor_has_role: '20' },
				actions: [
					...base.actions,
					{ type: 'ADD_ROLE', config: { target_user: 'actor', role_ids: '20' } },
				],
			},
			meta,
			names,
			tr
		);
		expect(s.sentence).toContain(
			'but only if the account is at least 3 days old and the person has @Member'
		);
		expect(s.sentence).toContain(
			'send a message in #welcome, then give @Member to the member who triggered it'
		);
	});

	it('says what is missing while it is unfinished', () => {
		const s = summarize({ ...base, triggers: [], actions: [] }, meta, noNames, tr);
		expect(s.incomplete).toBe(true);
		expect(s.sentence).toContain('(choose an event)');
		expect(s.sentence).toContain('choose what SpaceBot should do');
	});

	it('does not count "any" and "ALL" pickers as conditions', () => {
		const s = summarize(
			{
				...base,
				filters: {
					channel_id: 'ALL',
					actor_has_role: 'ALL',
					bot_filter: 'any',
					github_repo: 'ALL',
				},
			},
			meta,
			noNames,
			tr
		);
		expect(s.conditions).toEqual([]);
	});

	it('describes time windows, including exclusion', () => {
		const tw = JSON.stringify({
			mode: 'exclude',
			windows: [{ days: ['sat', 'sun'], start: '22:00', end: '06:00' }],
		});
		const s = summarize({ ...base, filters: { time_windows: tw } }, meta, noNames, tr);
		expect(s.conditions[0]).toBe('it is not during Sat, Sun 22:00 to 06:00');
	});

	it('property: never throws, mentions each trigger and action once, no raw keys leak', () => {
		// The sentence echoes what the owner typed, so a value that itself reads "{abc}" is
		// text, not a leaked key. Keep braces out of the generated text to test the keys.
		const plain = fc.string().filter((text) => !/[{}]/.test(text));
		fc.assert(
			fc.property(
				fc.subarray(eventKeys, { maxLength: 3 }),
				fc.dictionary(fc.constantFrom(...filterKeys), plain),
				fc.array(
					fc.record({
						type: fc.constantFrom(...actionKeys),
						config: fc.dictionary(plain, fc.oneof(plain, fc.integer())),
					}),
					{ maxLength: 4 }
				),
				(triggers, filters, actions) => {
					const s = summarize(
						{ name: 'n', triggers, filters, actions },
						meta,
						noNames,
						tr
					);
					expect(s.when).toHaveLength(triggers.length);
					expect(s.actions).toHaveLength(actions.length);
					expect(s.incomplete).toBe(triggers.length === 0 || actions.length === 0);
					expect(s.sentence.endsWith('.')).toBe(true);
					expect(s.sentence).not.toMatch(/automations\.[a-z]/);
					expect(s.sentence).not.toMatch(/\{[a-z_]+\}/);
				}
			)
		);
	});
});

describe('small helpers', () => {
	it('joinList reads naturally', () => {
		expect(joinList([], 'or')).toBe('');
		expect(joinList(['a'], 'or')).toBe('a');
		expect(joinList(['a', 'b'], 'or')).toBe('a or b');
		expect(joinList(['a', 'b', 'c'], 'and')).toBe('a, b and c');
	});

	it('relativeTime is never negative and null without a date', () => {
		const now = new Date('2026-12-05T12:00:00Z');
		expect(relativeTime(null, now, tr)).toBeNull();
		expect(relativeTime('garbage', now, tr)).toBeNull();
		expect(relativeTime('2026-12-05 11:59:30', now, tr)).toBe('just now');
		expect(relativeTime('2026-12-05 11:30:00', now, tr)).toBe('30m ago');
		expect(relativeTime('2026-12-05 09:00:00', now, tr)).toBe('3h ago');
		expect(relativeTime('2026-12-03 12:00:00', now, tr)).toBe('2d ago');
		expect(relativeTime('2026-11-01 12:00:00', now, tr)).toBe('2026-11-01');
		expect(relativeTime('2027-01-01 00:00:00', now, tr)).toBe('just now');
	});
});

describe('translations', () => {
	const files = [
		'src/lib/automation/editor.ts',
		'src/lib/components/automations/AutomationEditor.svelte',
		'src/lib/components/automations/ActionConfigFields.svelte',
		'src/routes/admin/[serverId]/automations/+page.svelte',
		'src/routes/admin/[serverId]/automations/new/+page.svelte',
		'src/routes/admin/[serverId]/automations/[automationId]/+page.svelte',
	];
	const literal = new Set<string>();
	for (const f of files) {
		const src = readFileSync(f, 'utf8');
		for (const m of src.matchAll(/'(automations\.[A-Za-z_.]+)'/g)) literal.add(m[1]);
	}
	// Keys built from a variable: automations.cond.<filter>, .day.<d>, .user.<source>
	const dynamic = [
		...[
			'actor_has_role',
			'actor_missing_role',
			'target_has_role',
			'actor_id',
			'not_actor_id',
		].map((k) => `automations.cond.${k}`),
		...[
			'content_contains',
			'content_regex',
			'embed_contains',
			'github_branch',
			'github_repo',
			'button_custom_id',
			'inbound_webhook',
			'min_account_age_days',
			'max_account_age_days',
			'min_users',
			'rearm_below',
			'cooldown_minutes',
		].map((k) => `automations.cond.${k}`),
		...['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => `automations.day.${d}`),
		...['actor', 'target', 'specific_user'].map((s) => `automations.user.${s}`),
	];

	it('every key the editor uses exists in English and Spanish', () => {
		for (const key of [...literal, ...dynamic]) {
			if (key.endsWith('.')) continue;
			expect(en[key], `en ${key}`).toBeTruthy();
			expect(es[key], `es ${key}`).toBeTruthy();
		}
	});

	it('Spanish keeps the same placeholders as English', () => {
		for (const key of Object.keys(en).filter((k) => k.startsWith('automations.'))) {
			const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
			expect(ph(es[key] ?? ''), key).toEqual(ph(en[key]));
		}
	});
});

describe('the on/off switch on the edit page', () => {
	it('posts the value the click asks for, not the one it already has', async () => {
		// SvelteKit reads the form before the enhance callback runs, so the hidden input has to
		// carry the flipped value itself (a past bug: the switch never changed anything).
		const { readFileSync } = await import('node:fs');
		const src = readFileSync('src/lib/components/automations/AutomationEditor.svelte', 'utf8');
		expect(src).toContain('name="enabled" value={!enabled}');
	});
});
