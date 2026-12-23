import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseCommandForm } from '../lib/server/command-form.js';

/**
 * Builds the entries the editor's markup submits, so these tests exercise the
 * real field contract (see the header of src/lib/server/command-form.ts).
 */
interface TestOption {
	name: string;
	description: string;
	type: number; // UI type
	required: boolean;
	defaultValue: string;
	choices: Array<{ name: string; value: string }>;
	extra?: Record<string, unknown>;
}

function formFor(opts: {
	name?: string;
	description?: string;
	flags?: string[];
	options?: TestOption[];
	extra?: Array<[string, string]>;
}): FormData {
	const f = new FormData();
	f.set('name', opts.name ?? 'hello');
	f.set('description', opts.description ?? 'Says hello');
	for (const flag of opts.flags ?? []) f.set(flag, 'true');
	(opts.options ?? []).forEach((o, i) => {
		f.append('option_extra[]', JSON.stringify(o.extra ?? {}));
		f.append('option_name[]', o.name);
		f.append('option_description[]', o.description);
		f.append('option_type[]', String(o.type));
		if (o.required) f.append('option_required[]', String(i));
		f.append('option_default[]', o.required ? '' : o.defaultValue);
		if (o.type === 103 || o.type === 104) {
			for (const c of o.choices) {
				f.append(`option_choice_name[${i}][]`, c.name);
				f.append(`option_choice_value[${i}][]`, c.value);
			}
		}
	});
	for (const [k, v] of opts.extra ?? []) f.append(k, v);
	return f;
}

const optionArb = fc.record({
	name: fc.stringMatching(/^[a-z][a-z0-9_]{0,15}$/),
	description: fc.stringMatching(/^[A-Za-z0-9 ]{1,30}$/),
	type: fc.constantFrom(3, 4, 5, 6, 7, 8, 10),
	required: fc.boolean(),
	defaultValue: fc.constantFrom('', '7'),
	choices: fc.constant([] as TestOption['choices']),
});

describe('parseCommandForm', () => {
	it('reads both context-menu flags independently', () => {
		const cases: Array<[string[], boolean, boolean]> = [
			[[], false, false],
			[['context_menu_user'], true, false],
			[['context_menu_message'], false, true],
			[['context_menu_user', 'context_menu_message'], true, true],
		];
		for (const [flags, user, message] of cases) {
			const p = parseCommandForm(formFor({ flags }));
			expect(p.contextMenuUser).toBe(user);
			expect(p.contextMenuMessage).toBe(message);
		}
	});

	it('reads every simple flag only when it is "true"', () => {
		const p = parseCommandForm(formFor({ flags: ['ephemeral', 'defer', 'require_voice'] }));
		expect([p.ephemeral, p.defer, p.requireVoice]).toEqual([true, true, true]);
		const off = parseCommandForm(formFor({}));
		expect([off.ephemeral, off.defer, off.requireVoice]).toEqual([false, false, false]);
	});

	it('keeps ephemeral_option, permissions and role rules', () => {
		const p = parseCommandForm(
			formFor({
				extra: [
					['ephemeral_option', 'private'],
					['default_member_permissions', '32'],
					['allow_roles', '111111111111111111,222222222222222222'],
					['deny_roles', '222222222222222222'],
				],
			})
		);
		expect(p.ephemeralOption).toBe('private');
		expect(p.defaultMemberPermissions).toBe('32');
		// A role in both lists is denied.
		expect(p.accessRules).toEqual({
			allow_roles: ['111111111111111111'],
			deny_roles: ['222222222222222222'],
		});
	});

	it('maps choice UI types to Discord types and parses integer choice values', () => {
		const p = parseCommandForm(
			formFor({
				options: [
					{
						name: 'size',
						description: 'd',
						type: 104,
						required: false,
						defaultValue: '',
						choices: [{ name: 'One', value: '1' }],
					},
					{
						name: 'word',
						description: 'd',
						type: 103,
						required: false,
						defaultValue: '',
						choices: [{ name: 'Hi', value: 'hi' }],
					},
				],
			})
		);
		expect(p.options[0]).toMatchObject({ type: 4, choices: [{ name: 'One', value: 1 }] });
		expect(p.options[1]).toMatchObject({ type: 3, choices: [{ name: 'Hi', value: 'hi' }] });
	});

	it('carries unknown option keys through untouched and keeps subcommands', () => {
		const p = parseCommandForm(
			formFor({
				options: [
					{
						name: 'n',
						description: 'd',
						type: 4,
						required: false,
						defaultValue: '',
						choices: [],
						extra: { min_value: 1, max_value: 5 },
					},
					{
						name: 'sub',
						description: 'd',
						type: 1,
						required: true,
						defaultValue: '',
						choices: [],
						extra: { options: [{ name: 'inner', description: 'i', type: 3 }] },
					},
				],
			})
		);
		expect(p.options[0]).toMatchObject({ min_value: 1, max_value: 5 });
		const sub = p.options.find((o) => o.type === 1)!;
		expect(sub.options).toEqual([{ name: 'inner', description: 'i', type: 3 }]);
		expect(sub.required).toBe(false); // Discord rejects `required` on a subcommand
	});

	it('extras can never overwrite the editable fields', () => {
		const p = parseCommandForm(
			formFor({
				options: [
					{
						name: 'real',
						description: 'd',
						type: 3,
						required: false,
						defaultValue: '',
						choices: [],
						extra: { name: 'fake', type: 99, required: true },
					},
				],
			})
		);
		expect(p.options[0]).toMatchObject({ name: 'real', type: 3, required: false });
	});

	it('survives garbage in option_extra', () => {
		const f = formFor({
			options: [
				{
					name: 'a',
					description: 'd',
					type: 3,
					required: false,
					defaultValue: '',
					choices: [],
				},
			],
		});
		f.set('option_extra[]', '{not json');
		expect(parseCommandForm(f).options).toHaveLength(1);
	});

	it('round-trips any set of options, required first, nothing dropped', () => {
		fc.assert(
			fc.property(fc.array(optionArb, { maxLength: 12 }), (options) => {
				const p = parseCommandForm(formFor({ options }));
				expect(p.options).toHaveLength(options.length);
				const firstOptional = p.options.findIndex((o) => !o.required);
				if (firstOptional !== -1) {
					expect(p.options.slice(firstOptional).every((o) => !o.required)).toBe(true);
				}
				// Same multiset of names, requiredness and types.
				const key = (o: { name: string; required: boolean; type: number }) =>
					`${o.name}|${o.required}|${o.type}`;
				expect(p.options.map(key).sort()).toEqual(options.map(key).sort());
				for (const o of p.options) {
					if (o.required) expect(o.default).toBeUndefined();
				}
			})
		);
	});

	it('reads stacked actions with their routing', () => {
		const f = formFor({});
		f.append('action_type[]', 'SEND_MESSAGE');
		f.append('action_type[]', 'ADD_ROLE');
		f.set('action_config.0.content', 'hi');
		f.set('action_config.1.role_id', '5');
		f.set('action_group.1', ' g ');
		f.set('action_condition_mode.1', 'if_equals');
		f.set('action_condition_option.1', 'who');
		f.set('action_condition_value.1', 'x');
		const p = parseCommandForm(f);
		expect(p.actionType).toBe('MULTIPLE');
		expect(p.actions[0]).toMatchObject({
			type: 'SEND_MESSAGE',
			config: { content: 'hi' },
			group: 'default',
			condition: { mode: 'always' },
		});
		expect(p.actions[1]).toMatchObject({
			type: 'ADD_ROLE',
			config: { role_id: '5' },
			group: 'g',
			condition: { mode: 'if_equals', option: 'who', value: 'x' },
		});
	});

	it('derives the legacy action type', () => {
		expect(parseCommandForm(formFor({})).actionType).toBe('NONE');
		const f = formFor({});
		f.append('action_type[]', 'ADD_ROLE');
		expect(parseCommandForm(f).actionType).toBe('ADD_ROLE');
	});

	it('builds an embed only for the embed reply type', () => {
		const embed = formFor({
			extra: [
				['response_type', 'embed'],
				['embed_title', 'T'],
				['embed_color', '#ff0000'],
			],
		});
		expect(parseCommandForm(embed).responseEmbed).toEqual({
			title: 'T',
			description: undefined,
			color: 0xff0000,
		});
		const message = formFor({
			extra: [
				['response_type', 'message'],
				['embed_title', 'T'],
			],
		});
		expect(parseCommandForm(message).responseEmbed).toBeNull();
	});
});
