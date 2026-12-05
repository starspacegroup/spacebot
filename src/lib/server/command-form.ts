/**
 * One reader for the command editor's form, used by both the create and the
 * edit action so the two can never disagree about which fields exist.
 *
 * Field contract (all produced by `CommandEditor.svelte`):
 *   name, description, response_type, response_content,
 *   embed_title, embed_description, embed_color,
 *   ephemeral, ephemeral_option, defer, require_voice,
 *   context_menu_user, context_menu_message,
 *   default_member_permissions, allow_roles, deny_roles,
 *   option_name[], option_description[], option_type[], option_required[] (value = index),
 *   option_default[], option_extra[] (JSON), option_choice_name[i][], option_choice_value[i][],
 *   action_type[], action_config.<i>.<key>, action_group.<i>,
 *   action_condition_mode.<i>, action_condition_option.<i>, action_condition_value.<i>
 */
import { roleIdsFromField } from '$lib/discord/command-access.js';
import {
	hexToEmbedColor,
	normalizeOptionName,
	requiredFirst,
	toDiscordType,
} from '$lib/command-editor.js';

export interface ParsedOption {
	name: string;
	description: string;
	type: number;
	required: boolean;
	default?: string;
	choices?: Array<{ name: string; value: string | number }>;
	[extra: string]: unknown;
}

export interface ParsedAction {
	type: string;
	config: Record<string, FormDataEntryValue>;
	group: string;
	condition: { mode: string; option: string; value: string };
}

export interface ParsedCommandForm {
	name: string;
	description: string;
	ephemeral: boolean;
	ephemeralOption: string | null;
	defer: boolean;
	requireVoice: boolean;
	contextMenuUser: boolean;
	contextMenuMessage: boolean;
	responseType: string;
	responseContent: string | null;
	responseEmbed: { title?: string; description?: string; color: number } | null;
	defaultMemberPermissions: string | null;
	accessRules: { allow_roles: string[]; deny_roles: string[] };
	options: ParsedOption[];
	actions: ParsedAction[];
	/** The legacy single-value action type: NONE, the one action's type, or MULTIPLE. */
	actionType: string;
}

const str = (v: FormDataEntryValue | null | undefined): string => (v == null ? '' : String(v));

/** Role rules: a role in both lists is denied, the safe reading of a contradiction. */
export function accessRulesFrom(formData: FormData) {
	const deny = roleIdsFromField(formData.get('deny_roles'));
	return {
		allow_roles: roleIdsFromField(formData.get('allow_roles')).filter(
			(id) => !deny.includes(id)
		),
		deny_roles: deny,
	};
}

export function parseOptions(formData: FormData): ParsedOption[] {
	const names = formData.getAll('option_name[]');
	const descs = formData.getAll('option_description[]');
	const types = formData.getAll('option_type[]');
	const required = formData.getAll('option_required[]').map(String);
	const defaults = formData.getAll('option_default[]');
	const extras = formData.getAll('option_extra[]');

	const options: ParsedOption[] = [];
	for (let i = 0; i < names.length; i++) {
		const name = normalizeOptionName(names[i]);
		if (!name) continue;

		let extra: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(str(extras[i]) || '{}');
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extra = parsed;
		} catch {
			extra = {};
		}
		const type = toDiscordType(types[i]);
		const isContainer = type === 1 || type === 2;

		const option: ParsedOption = {
			// Unknown keys first so the editable fields below always win.
			...extra,
			name,
			description: str(descs[i]) || 'No description',
			type,
			required: !isContainer && required.includes(String(i)),
		};
		delete option.choices;
		delete option.default;

		const def = str(defaults[i]);
		if (!option.required && !isContainer && def) option.default = def;

		if (!isContainer) {
			const choiceNames = formData.getAll(`option_choice_name[${i}][]`);
			const choiceValues = formData.getAll(`option_choice_value[${i}][]`);
			if (choiceNames.length > 0) {
				const choices: NonNullable<ParsedOption['choices']> = [];
				for (let j = 0; j < choiceNames.length; j++) {
					if (choiceNames[j] && choiceValues[j]) {
						choices.push({
							name: str(choiceNames[j]),
							value:
								type === 4
									? parseInt(str(choiceValues[j]), 10)
									: str(choiceValues[j]),
						});
					}
				}
				option.choices = choices;
			}
		}
		options.push(option);
	}
	// Discord refuses a required option listed after an optional one.
	return requiredFirst(options);
}

export function parseActions(formData: FormData): ParsedAction[] {
	const types = formData.getAll('action_type[]');
	const actions: ParsedAction[] = [];
	for (let i = 0; i < types.length; i++) {
		if (!types[i]) continue;
		const config: Record<string, FormDataEntryValue> = {};
		const prefix = `action_config.${i}.`;
		for (const [key, value] of formData.entries()) {
			if (key.startsWith(prefix)) config[key.slice(prefix.length)] = value;
		}
		actions.push({
			type: str(types[i]),
			config,
			group: str(formData.get(`action_group.${i}`) || 'default').trim() || 'default',
			condition: {
				mode: str(formData.get(`action_condition_mode.${i}`) || 'always'),
				option: str(formData.get(`action_condition_option.${i}`)).trim(),
				value: str(formData.get(`action_condition_value.${i}`)),
			},
		});
	}
	return actions;
}

export function parseCommandForm(formData: FormData): ParsedCommandForm {
	const responseType = str(formData.get('response_type')) || 'message';
	const actions = parseActions(formData);

	let responseEmbed: ParsedCommandForm['responseEmbed'] = null;
	if (responseType === 'embed') {
		const title = str(formData.get('embed_title'));
		const description = str(formData.get('embed_description'));
		if (title || description) {
			responseEmbed = {
				title: title || undefined,
				description: description || undefined,
				color: formData.get('embed_color')
					? hexToEmbedColor(str(formData.get('embed_color')))
					: 0x5865f2,
			};
		}
	}

	return {
		name: str(formData.get('name')).trim(),
		description: str(formData.get('description')).trim(),
		ephemeral: formData.get('ephemeral') === 'true',
		ephemeralOption: str(formData.get('ephemeral_option')) || null,
		defer: formData.get('defer') === 'true',
		requireVoice: formData.get('require_voice') === 'true',
		contextMenuUser: formData.get('context_menu_user') === 'true',
		contextMenuMessage: formData.get('context_menu_message') === 'true',
		responseType,
		responseContent: str(formData.get('response_content')) || null,
		responseEmbed,
		defaultMemberPermissions: str(formData.get('default_member_permissions')) || null,
		accessRules: accessRulesFrom(formData),
		options: parseOptions(formData),
		actions,
		actionType:
			actions.length === 0 ? 'NONE' : actions.length === 1 ? actions[0].type : 'MULTIPLE',
	};
}
