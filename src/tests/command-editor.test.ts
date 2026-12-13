import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	MAX_OPTIONS,
	actionsToDrafts,
	computePermissions,
	embedColorToHex,
	fillSampleVariables,
	hexToEmbedColor,
	groupNestedOptions,
	nestedOptions,
	newOptionDraft,
	normalizeOptionName,
	optionToDraft,
	presetForPermission,
	previewOptions,
	requiredFirst,
	sectionForKey,
	subcommandNames,
	toDiscordType,
	tokenizeMarkdown,
	validateCommand,
	validateCommandName,
	type DraftToValidate,
	type OptionDraft,
} from '../lib/command-editor.js';
import { PERMISSION_PRESETS } from '../lib/db/commands.js';

const draft = (over: Partial<DraftToValidate> = {}): DraftToValidate => ({
	name: 'hello',
	description: 'Says hello',
	options: [],
	actions: [],
	responseType: 'message',
	responseContent: '',
	embedTitle: '',
	embedDescription: '',
	...over,
});

const option = (over: Partial<OptionDraft> = {}): OptionDraft => ({
	...newOptionDraft(),
	name: 'who',
	...over,
});

describe('option drafts', () => {
	it('shows a text option with choices as the choice type, and maps back', () => {
		const d = optionToDraft({
			name: 'color',
			description: 'pick',
			type: 3,
			choices: [{ name: 'Red', value: 'r' }],
		});
		expect(d.type).toBe(103);
		expect(toDiscordType(d.type)).toBe(3);
		expect(optionToDraft({ name: 'n', type: 4, choices: [{ name: 'a', value: 1 }] }).type).toBe(
			104
		);
	});

	it('keeps everything the editor cannot edit in `extra`', () => {
		const d = optionToDraft({
			name: 'n',
			description: 'd',
			type: 4,
			min_value: 1,
			max_value: 9,
			channel_types: [0],
		});
		expect(d.extra).toEqual({ min_value: 1, max_value: 9, channel_types: [0] });
	});

	it('never loses a stored default or choice value to the draft', () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1 }),
				fc.array(fc.record({ name: fc.string(), value: fc.string() }), { maxLength: 5 }),
				(def, choices) => {
					const d = optionToDraft({ name: 'x', type: 3, default: def, choices });
					expect(d.defaultValue).toBe(def);
					expect(d.choices).toEqual(choices);
				}
			)
		);
	});
});

describe('requiredFirst', () => {
	it('is a stable partition that keeps every option', () => {
		fc.assert(
			fc.property(
				fc.array(fc.record({ id: fc.nat(), required: fc.boolean() }), { maxLength: 30 }),
				(opts) => {
					const out = requiredFirst(opts);
					expect(out).toHaveLength(opts.length);
					const firstOptional = out.findIndex((o) => !o.required);
					if (firstOptional !== -1) {
						expect(out.slice(firstOptional).every((o) => !o.required)).toBe(true);
					}
					// Stable: relative order inside each group is unchanged.
					expect(out.filter((o) => o.required)).toEqual(opts.filter((o) => o.required));
					expect(out.filter((o) => !o.required)).toEqual(opts.filter((o) => !o.required));
				}
			)
		);
	});
});

describe('names', () => {
	it('lower-cases and underscores option names', () => {
		expect(normalizeOptionName('Hello  World')).toBe('hello_world');
	});

	it('accepts exactly the names the server accepts', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 40 }), (name) => {
				const serverOk = /^[\w-]{1,32}$/.test(name.trim());
				expect(validateCommandName(name) === null).toBe(serverOk);
			})
		);
	});
});

describe('validateCommand', () => {
	it('passes a minimal valid command', () => {
		expect(validateCommand(draft())).toEqual({});
	});

	it('needs a name and a description', () => {
		const e = validateCommand(draft({ name: '', description: ' ' }));
		expect(e.name.code).toBe('nameRequired');
		expect(e.description.code).toBe('descriptionRequired');
	});

	it('skips every check for a permissions-only override', () => {
		expect(validateCommand(draft({ name: '', permissionsOnly: true }))).toEqual({});
	});

	it('flags duplicate and unnamed options', () => {
		const e = validateCommand(
			draft({
				options: [option(), option({ name: 'WHO' }), option({ name: '' })],
			})
		);
		expect(e['option.1.name'].code).toBe('optionNameDuplicate');
		expect(e['option.2.name'].code).toBe('optionNameRequired');
		expect(e['option.0.name']).toBeUndefined();
	});

	it('caps the number of options', () => {
		const many = Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => option({ name: `o${i}` }));
		expect(validateCommand(draft({ options: many })).options.code).toBe('tooManyOptions');
	});

	it('wants choices on a choice option and whole numbers on an integer one', () => {
		expect(
			validateCommand(draft({ options: [option({ type: 103 })] }))['option.0.choices'].code
		).toBe('choicesRequired');
		expect(
			validateCommand(
				draft({ options: [option({ type: 104, choices: [{ name: 'a', value: '1.5' }] })] })
			)['option.0.choices'].code
		).toBe('choiceNotInteger');
		expect(
			validateCommand(
				draft({
					options: [
						option({
							type: 103,
							choices: [
								{ name: 'a', value: 'x' },
								{ name: 'b', value: 'X' },
							],
						}),
					],
				})
			)['option.0.choices'].code
		).toBe('choiceDuplicate');
		expect(
			validateCommand(
				draft({
					options: [option({ type: 103, choices: [{ name: 'a', value: 'x' }] })],
				})
			)
		).toEqual({});
	});

	it('requires an action type and its required fields', () => {
		const action = (type: string, config = {}) => ({
			uid: 'a',
			open: true,
			type,
			config,
			group: 'default',
			condition: { mode: 'always', option: '', value: '' },
		});
		const e = validateCommand(
			draft({
				actions: [action(''), action('ADD_ROLE', { role_id: ' ' })],
				requiredConfigKeys: (t) => (t === 'ADD_ROLE' ? ['role_id'] : []),
			})
		);
		expect(e['action.0.type'].code).toBe('actionTypeRequired');
		expect(e['action.1.role_id'].code).toBe('fieldRequired');
	});

	it('checks a run condition points at an option that still exists', () => {
		const a = {
			uid: 'a',
			open: true,
			type: 'X',
			config: {},
			group: 'default',
			condition: { mode: 'if_equals', option: 'gone', value: '1' },
		};
		expect(
			validateCommand(draft({ actions: [a], options: [option({ name: 'who' })] }))[
				'action.0.condition'
			].code
		).toBe('conditionOptionMissing');
	});

	it('only ever reports keys that map to a section', () => {
		fc.assert(
			fc.property(fc.string(), fc.string({ maxLength: 150 }), (name, description) => {
				for (const key of Object.keys(validateCommand(draft({ name, description })))) {
					expect(['basics', 'options', 'actions', 'reply']).toContain(sectionForKey(key));
				}
			})
		);
	});
});

describe('permissions', () => {
	it('round-trips every known preset', () => {
		for (const [key, preset] of Object.entries(PERMISSION_PRESETS)) {
			if (key === 'custom') continue;
			const stored = computePermissions(key, [], PERMISSION_PRESETS);
			expect(presetForPermission(stored || null, PERMISSION_PRESETS)).toBe(
				preset.value ? key : 'everyone'
			);
		}
	});

	it('treats an unknown stored value as custom and keeps it', () => {
		expect(presetForPermission('12345', PERMISSION_PRESETS)).toBe('custom');
		expect(computePermissions('custom', ['12345'], PERMISSION_PRESETS)).toBe('12345');
		expect(computePermissions('custom', [], PERMISSION_PRESETS)).toBe('');
	});
});

describe('embed colour', () => {
	it('round-trips any 24-bit colour', () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 0xffffff }), (c) => {
				expect(hexToEmbedColor(embedColorToHex(c))).toBe(c);
			})
		);
	});
	it('falls back to blurple', () => {
		expect(hexToEmbedColor('nope')).toBe(0x5865f2);
		expect(embedColorToHex(undefined)).toBe('#5865f2');
	});
});

describe('actionsToDrafts', () => {
	const schema = (t: string) =>
		t === 'SEND'
			? { text: { type: 'text' }, chans: { type: 'channel_multi', default: 'ALL' } }
			: {};
	it('reads the array form, defaulting routing and unset config', () => {
		const [a] = actionsToDrafts({ actions: [{ type: 'SEND', config: {} }] }, schema);
		expect(a.group).toBe('default');
		expect(a.condition.mode).toBe('always');
		expect(a.config).toEqual({ text: '', chans: 'ALL' });
	});
	it('reads the legacy single action', () => {
		const drafts = actionsToDrafts(
			{ action_type: 'SEND', action_config: { text: 'hi' } },
			schema
		);
		expect(drafts).toHaveLength(1);
		expect(drafts[0].config.text).toBe('hi');
	});
	it('reads nothing for NONE', () => {
		expect(actionsToDrafts({ action_type: 'NONE' }, schema)).toEqual([]);
		expect(actionsToDrafts(null, schema)).toEqual([]);
	});
});

describe('preview helpers', () => {
	it('lists named options, required first, with normalised names', () => {
		const out = previewOptions([
			option({ name: 'Zed' }),
			option({ name: 'Who Else', required: true }),
			option({ name: '' }),
		]);
		expect(out.map((o) => o.name)).toEqual(['who_else', 'zed']);
	});

	it('fills known placeholders and leaves unknown ones alone', () => {
		const opts = [option({ name: 'who' })];
		expect(fillSampleVariables('Hi {user.mention} {option.who} {nope}', opts)).toBe(
			'Hi @You <who> {nope}'
		);
		expect(fillSampleVariables('{option.missing}', opts)).toBe('{option.missing}');
	});

	it('never throws and never leaves a known user placeholder', () => {
		fc.assert(
			fc.property(fc.string(), (s) => {
				expect(() => fillSampleVariables(s)).not.toThrow();
				expect(fillSampleVariables('{user.mention}' + s)).toContain('@You');
			})
		);
	});

	it('tokenizes markdown without losing text', () => {
		const segs = tokenizeMarkdown('a **b** `c` *d* __e__ f');
		expect(segs.map((s) => s.text).join('')).toBe('a b c d e f');
		expect(segs.find((s) => s.text === 'b')?.bold).toBe(true);
		expect(segs.find((s) => s.text === 'c')?.code).toBe(true);
	});

	it('plain text without markers is one segment', () => {
		fc.assert(
			fc.property(fc.stringMatching(/^[a-zA-Z0-9 .,!]{1,40}$/), (s) => {
				expect(tokenizeMarkdown(s)).toEqual([{ text: s }]);
			})
		);
	});
});

describe('commands built from subcommands', () => {
	// The shape /room is stored in: subcommands, one of which has an option of its own.
	const room = [
		optionToDraft({
			name: 'create',
			description: 'Make a room',
			type: 1,
			options: [
				{ name: 'name', description: 'What to call it', type: 3 },
				{ name: 'limit', description: 'Max people', type: 4 },
			],
		}),
		optionToDraft({ name: 'lock', description: 'Lock it', type: 1 }),
	];
	const action = (condition: any) => ({
		uid: 'a1',
		type: 'MANAGE_MANAGED_CHANNEL',
		config: { verb: 'lock' },
		group: 'lock',
		condition,
	});

	it('accepts an action that runs for one subcommand', () => {
		const errors = validateCommand(
			draft({
				options: room,
				actions: [
					action({ mode: 'if_equals', option: '__subcommand', value: 'lock' }),
				] as any,
			})
		);
		expect(Object.keys(errors).filter((k) => k.startsWith('action.'))).toEqual([]);
	});

	it('still rejects __subcommand on a command with no subcommands', () => {
		const errors = validateCommand(
			draft({
				options: [option()],
				actions: [
					action({ mode: 'if_equals', option: '__subcommand', value: 'lock' }),
				] as any,
			})
		);
		expect(errors['action.0.condition']?.code).toBe('conditionOptionMissing');
	});

	it('still rejects an option that does not exist', () => {
		const errors = validateCommand(
			draft({
				options: room,
				actions: [action({ mode: 'if_equals', option: 'nope', value: 'x' })] as any,
			})
		);
		expect(errors['action.0.condition']?.code).toBe('conditionOptionMissing');
	});

	it('lists subcommand names and the options nested inside them', () => {
		expect(subcommandNames(room)).toEqual(['create', 'lock']);
		expect(nestedOptions(room).map((o) => `${o.parent}.${o.name}`)).toEqual([
			'create.name',
			'create.limit',
		]);
	});

	it('finds subcommands inside a subcommand group', () => {
		const grouped = optionToDraft({
			name: 'admin',
			description: 'Admin',
			type: 2,
			options: [{ name: 'purge', description: 'Purge', type: 1 }],
		});
		expect(subcommandNames([grouped])).toEqual(['purge']);
	});
});

describe('options repeated across subcommands', () => {
	// /room has `user` under invite, kick, mute and more, and `limit` under both create and limit.
	const room = [
		optionToDraft({ name: 'create', type: 1, options: [{ name: 'limit', type: 4 }] }),
		optionToDraft({ name: 'limit', type: 1, options: [{ name: 'limit', type: 4 }] }),
		optionToDraft({ name: 'invite', type: 1, options: [{ name: 'user', type: 6 }] }),
		optionToDraft({ name: 'kick', type: 1, options: [{ name: 'user', type: 6 }] }),
	];

	it('lists each name once, with every subcommand it appears in', () => {
		const groups = groupNestedOptions(nestedOptions(room));
		expect(groups.map((g) => g.name)).toEqual(['limit', 'user']);
		expect(groups.find((g) => g.name === 'limit')?.parents).toEqual(['create', 'limit']);
		expect(groups.find((g) => g.name === 'user')?.parents).toEqual(['invite', 'kick']);
	});

	it('property: grouped names are unique however the options repeat', () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom('user', 'limit', 'name', 'who', 'User'), {
					maxLength: 30,
				}),
				(names) => {
					const nested = names.map((name, i) => ({
						name,
						type: 3,
						description: '',
						parent: `sub${i % 4}`,
					}));
					const keys = groupNestedOptions(nested).map((g) => g.name.toLowerCase());
					expect(new Set(keys).size).toBe(keys.length);
				}
			)
		);
	});
});
