/**
 * Pure logic behind the command editor (`CommandEditor.svelte`).
 *
 * Everything here is framework-free so it can be unit tested and shared by the
 * editor (client) and the form parser (server): turning a stored command into
 * editable drafts, checking a draft, and building the sample text the live
 * preview shows.
 */

export const NAME_MAX = 32;
export const DESCRIPTION_MAX = 100;
export const MAX_OPTIONS = 25;
export const MAX_CHOICES = 25;
export const CHOICE_NAME_MAX = 100;

/** The editor's "choice" option types are not Discord types; they map to 3 / 4. */
export const UI_CHOICE_TEXT = 103;
export const UI_CHOICE_INTEGER = 104;

/** Discord option types that nest further options; the editor never edits these. */
export const CONTAINER_TYPES = [1, 2];

/**
 * Pseudo-options the interaction handler adds for a command built from subcommands, so
 * an action can run only for one of them. They are not in the option list; they are
 * derived from it.
 */
export const SUBCOMMAND_KEY = '__subcommand';
export const SUBCOMMAND_GROUP_KEY = '__subcommand_group';
export const SUBCOMMAND_PATH_KEY = '__subcommand_path';
export const SUBCOMMAND_KEYS = [SUBCOMMAND_KEY, SUBCOMMAND_GROUP_KEY, SUBCOMMAND_PATH_KEY];

/** A nested option as stored on Discord's side, flattened out of its subcommand. */
export interface NestedOption {
	name: string;
	type: number;
	description: string;
	/** The subcommand it belongs to, for display. */
	parent: string;
}

/** Raw stored options nested under a container option (`extra.options`). */
function storedChildren(option: { extra?: Record<string, unknown> }): any[] {
	const children = option?.extra?.options;
	return Array.isArray(children) ? children : [];
}

/** Names of every subcommand (type 1), including those inside a subcommand group (type 2). */
export function subcommandNames(options: Array<{ name: string; type: number; extra?: any }>) {
	const names: string[] = [];
	for (const option of options) {
		if (option.type === 1 && option.name) names.push(normalizeOptionName(option.name));
		if (option.type === 2) {
			for (const child of storedChildren(option)) {
				if (child?.type === 1 && child?.name) names.push(String(child.name));
			}
		}
	}
	return names;
}

export function subcommandGroupNames(options: Array<{ name: string; type: number }>) {
	return options.filter((o) => o.type === 2 && o.name).map((o) => normalizeOptionName(o.name));
}

/** Options that live inside subcommands, which the editor otherwise cannot see. */
export function nestedOptions(
	options: Array<{ name: string; type: number; extra?: any }>
): NestedOption[] {
	const found: NestedOption[] = [];
	const walk = (raw: any, parent: string) => {
		if (!raw) return;
		if (raw.type === 1 || raw.type === 2) {
			for (const child of Array.isArray(raw.options) ? raw.options : []) {
				walk(child, raw.name || parent);
			}
			return;
		}
		if (raw.name) {
			found.push({
				name: String(raw.name),
				type: Number(raw.type) || 3,
				description: String(raw.description ?? ''),
				parent,
			});
		}
	};
	for (const option of options) {
		if (option.type === 1 || option.type === 2) {
			for (const child of storedChildren(option)) walk(child, option.name);
		}
	}
	return found;
}

/**
 * Nested options grouped by name. The interaction handler flattens every subcommand's options
 * into one set keyed by name, so `/room invite user` and `/room kick user` are the same `user`
 * as far as an action can tell. Offering it once, with the subcommands it appears in, also
 * keeps a picker's keys unique.
 */
export interface NestedOptionGroup {
	name: string;
	type: number;
	description: string;
	parents: string[];
}

export function groupNestedOptions(nested: NestedOption[]): NestedOptionGroup[] {
	const groups = new Map<string, NestedOptionGroup>();
	for (const option of nested) {
		const key = normalizeOptionName(option.name);
		if (!key) continue;
		const group = groups.get(key);
		if (!group) {
			groups.set(key, {
				name: option.name,
				type: option.type,
				description: option.description,
				parents: [option.parent],
			});
		} else if (!group.parents.includes(option.parent)) {
			group.parents.push(option.parent);
		}
	}
	return [...groups.values()];
}

const NAME_RE = /^[\w-]{1,32}$/;

export interface ChoiceDraft {
	name: string;
	value: string;
}

let uidCounter = 0;
/** A key for keyed `{#each}` blocks; never submitted. */
export function nextUid(prefix = 'u'): string {
	uidCounter += 1;
	return `${prefix}${uidCounter}`;
}

export interface OptionDraft {
	/** UI only: keeps a card's identity (and open state) when the list is reordered. */
	uid: string;
	open: boolean;
	name: string;
	description: string;
	/** UI type: a Discord type, or 103 / 104 for a text / whole-number choice list. */
	type: number;
	required: boolean;
	defaultValue: string;
	choices: ChoiceDraft[];
	/**
	 * Everything on the stored option that the editor has no control for
	 * (min/max, channel types, nested subcommand options). Carried through a save
	 * untouched so editing a command never silently strips it.
	 */
	extra: Record<string, unknown>;
}

export interface ActionDraft {
	uid: string;
	open: boolean;
	type: string;
	config: Record<string, any>;
	group: string;
	condition: { mode: string; option: string; value: string };
}

/** The name a user types is lower-cased and spaces become underscores, as the server does. */
export function normalizeOptionName(name: unknown): string {
	return String(name ?? '')
		.toLowerCase()
		.replace(/\s+/g, '_');
}

export function isContainerType(type: number): boolean {
	return CONTAINER_TYPES.includes(type);
}

export function isChoiceUiType(type: number): boolean {
	return type === UI_CHOICE_TEXT || type === UI_CHOICE_INTEGER;
}

/** UI type to the Discord type that is stored (103 -> 3, 104 -> 4). */
export function toDiscordType(uiType: unknown): number {
	const value = parseInt(String(uiType), 10) || 3;
	if (value === UI_CHOICE_TEXT) return 3;
	if (value === UI_CHOICE_INTEGER) return 4;
	return value;
}

const KNOWN_OPTION_KEYS = ['name', 'description', 'type', 'required', 'default', 'choices'];

/** A stored option as the editor holds it. A text/integer option with choices shows as a choice type. */
export function optionToDraft(raw: Record<string, any>): OptionDraft {
	const choices: ChoiceDraft[] = Array.isArray(raw?.choices)
		? raw.choices.map((c: any) => ({
				name: String(c?.name ?? ''),
				value: String(c?.value ?? ''),
			}))
		: [];
	let type = Number(raw?.type) || 3;
	if (choices.length > 0) {
		if (type === 3) type = UI_CHOICE_TEXT;
		else if (type === 4) type = UI_CHOICE_INTEGER;
	}
	const extra: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw ?? {})) {
		if (!KNOWN_OPTION_KEYS.includes(key)) extra[key] = value;
	}
	return {
		uid: nextUid('o'),
		open: false,
		name: String(raw?.name ?? ''),
		description: String(raw?.description ?? ''),
		type,
		required: !!raw?.required,
		defaultValue:
			raw?.default === undefined || raw?.default === null ? '' : String(raw.default),
		choices,
		extra,
	};
}

export function optionsToDrafts(raw: unknown): OptionDraft[] {
	return Array.isArray(raw) ? raw.map(optionToDraft) : [];
}

export function newOptionDraft(): OptionDraft {
	return {
		uid: nextUid('o'),
		open: true,
		name: '',
		description: '',
		type: 3,
		required: false,
		defaultValue: '',
		choices: [],
		extra: {},
	};
}

/** Stable partition: Discord rejects a command that lists a required option after an optional one. */
export function requiredFirst<T extends { required?: boolean }>(options: T[]): T[] {
	return [...options.filter((o) => o.required), ...options.filter((o) => !o.required)];
}

/** The permission preset key that matches a stored permission value. */
export function presetForPermission(
	perm: string | null | undefined,
	presets: Record<string, { value: string | null }>
): string {
	if (!perm) return 'everyone';
	for (const [key, preset] of Object.entries(presets)) {
		if (key !== 'custom' && preset.value === perm) return key;
	}
	return 'custom';
}

/** The value stored in `default_member_permissions` for a preset (or one custom flag). */
export function computePermissions(
	preset: string,
	customSelected: string[],
	presets: Record<string, { value: string | null }>
): string {
	if (preset === 'everyone') return '';
	if (preset === 'custom') return customSelected[0] ?? '';
	return presets[preset]?.value || '';
}

/** Which of the stored actions to edit: the array form, else the legacy single action. */
export function actionsToDrafts(
	command: Record<string, any> | null | undefined,
	schemaFor: (type: string) => Record<string, unknown>
): ActionDraft[] {
	const withDefaults = (a: any): ActionDraft => {
		const type = a?.type || 'NONE';
		const config = { ...(a?.config || {}) };
		const schema = schemaFor(type) as Record<string, any>;
		for (const key of Object.keys(schema)) {
			if (config[key] === undefined) config[key] = '';
			// An unset channel list means the schema's default ("all channels").
			if (
				config[key] === '' &&
				schema[key]?.type === 'channel_multi' &&
				schema[key]?.default
			) {
				config[key] = schema[key].default;
			}
		}
		return {
			uid: nextUid('a'),
			open: false,
			type,
			config,
			group: (a?.group || 'default').toString().trim() || 'default',
			condition: {
				mode: a?.condition?.mode || 'always',
				option: a?.condition?.option || '',
				value: String(a?.condition?.value ?? ''),
			},
		};
	};
	if (Array.isArray(command?.actions)) return command.actions.map(withDefaults);
	if (command?.action_type && command.action_type !== 'NONE') {
		return [withDefaults({ type: command.action_type, config: command.action_config || {} })];
	}
	return [];
}

export function newActionDraft(): ActionDraft {
	return {
		uid: nextUid('a'),
		open: true,
		type: '',
		config: {},
		group: 'default',
		condition: { mode: 'always', option: '', value: '' },
	};
}

/** `5865F2` / `#5865f2` style hex to the integer stored on an embed. */
export function hexToEmbedColor(hex: string | null | undefined): number {
	const parsed = parseInt(String(hex ?? '').replace('#', ''), 16);
	return Number.isFinite(parsed) ? parsed : 0x5865f2;
}

export function embedColorToHex(color: number | null | undefined): string {
	if (typeof color !== 'number' || !Number.isFinite(color) || color < 0 || color > 0xffffff) {
		return '#5865f2';
	}
	return `#${color.toString(16).padStart(6, '0')}`;
}

// --- Validation ------------------------------------------------------------

export interface ValidationIssue {
	/** Stable code; the editor maps it to a translated message `cmded.err.<code>`. */
	code: string;
	params?: Record<string, string | number>;
}

export type ValidationErrors = Record<string, ValidationIssue>;

export interface DraftToValidate {
	name: string;
	description: string;
	options: OptionDraft[];
	actions: ActionDraft[];
	responseType: string;
	responseContent: string;
	embedTitle: string;
	embedDescription: string;
	/** Skip the checks for fields a built-in permission override cannot change. */
	permissionsOnly?: boolean;
	/** Actions whose type needs a required field filled; supplied by the editor from the schema. */
	requiredConfigKeys?: (actionType: string) => string[];
}

export function validateCommandName(name: string): ValidationIssue | null {
	const value = String(name ?? '').trim();
	if (!value) return { code: 'nameRequired' };
	if (value.length > NAME_MAX) return { code: 'nameTooLong', params: { max: NAME_MAX } };
	if (!NAME_RE.test(value)) return { code: 'nameFormat' };
	return null;
}

/**
 * Check a draft. Keys are field ids the editor attaches messages to:
 * `name`, `description`, `options`, `option.<i>.name`, `option.<i>.choices`,
 * `option.<i>.default`, `action.<i>.type`, `action.<i>.<configKey>`,
 * `action.<i>.condition`, `reply`.
 */
/** A `__subcommand…` condition is real whenever the command has the subcommands it tests. */
export function isSubcommandCondition(
	key: string,
	options: Array<{ name: string; type: number; extra?: any }>
): boolean {
	if (key === SUBCOMMAND_GROUP_KEY) return subcommandGroupNames(options).length > 0;
	if (key === SUBCOMMAND_KEY || key === SUBCOMMAND_PATH_KEY) {
		return subcommandNames(options).length > 0;
	}
	return false;
}

export function validateCommand(draft: DraftToValidate): ValidationErrors {
	const errors: ValidationErrors = {};
	if (draft.permissionsOnly) return errors;

	const nameIssue = validateCommandName(draft.name);
	if (nameIssue) errors.name = nameIssue;

	const description = String(draft.description ?? '').trim();
	if (!description) errors.description = { code: 'descriptionRequired' };
	else if (description.length > DESCRIPTION_MAX) {
		errors.description = { code: 'descriptionTooLong', params: { max: DESCRIPTION_MAX } };
	}

	if (draft.options.length > MAX_OPTIONS) {
		errors.options = { code: 'tooManyOptions', params: { max: MAX_OPTIONS } };
	}

	const seen = new Map<string, number>();
	draft.options.forEach((option, i) => {
		if (isContainerType(option.type)) return;
		const name = normalizeOptionName(option.name);
		if (!name) errors[`option.${i}.name`] = { code: 'optionNameRequired' };
		else if (name.length > NAME_MAX || !NAME_RE.test(name)) {
			errors[`option.${i}.name`] = { code: 'optionNameFormat' };
		} else if (seen.has(name)) {
			errors[`option.${i}.name`] = { code: 'optionNameDuplicate' };
		}
		if (name) seen.set(name, (seen.get(name) ?? 0) + 1);

		if (String(option.description ?? '').length > DESCRIPTION_MAX) {
			errors[`option.${i}.description`] = {
				code: 'descriptionTooLong',
				params: { max: DESCRIPTION_MAX },
			};
		}

		if (isChoiceUiType(option.type)) {
			const filled = option.choices.filter((c) => c.name.trim() && c.value.trim());
			if (option.choices.length === 0 || filled.length === 0) {
				errors[`option.${i}.choices`] = { code: 'choicesRequired' };
			} else if (filled.length !== option.choices.length) {
				errors[`option.${i}.choices`] = { code: 'choiceIncomplete' };
			} else if (option.choices.length > MAX_CHOICES) {
				errors[`option.${i}.choices`] = {
					code: 'tooManyChoices',
					params: { max: MAX_CHOICES },
				};
			} else if (
				option.type === UI_CHOICE_INTEGER &&
				option.choices.some((c) => !/^-?\d+$/.test(c.value.trim()))
			) {
				errors[`option.${i}.choices`] = { code: 'choiceNotInteger' };
			} else if (
				new Set(option.choices.map((c) => c.value.trim().toLowerCase())).size !==
				option.choices.length
			) {
				errors[`option.${i}.choices`] = { code: 'choiceDuplicate' };
			} else if (option.choices.some((c) => c.name.trim().length > CHOICE_NAME_MAX)) {
				errors[`option.${i}.choices`] = {
					code: 'choiceNameTooLong',
					params: { max: CHOICE_NAME_MAX },
				};
			}
		}

		if (!option.required && option.defaultValue.trim()) {
			const v = option.defaultValue.trim();
			if ((option.type === 4 || option.type === UI_CHOICE_INTEGER) && !/^-?\d+$/.test(v)) {
				errors[`option.${i}.default`] = { code: 'defaultNotInteger' };
			} else if (option.type === 10 && !Number.isFinite(Number(v))) {
				errors[`option.${i}.default`] = { code: 'defaultNotNumber' };
			}
		}
	});

	draft.actions.forEach((action, i) => {
		if (!action.type) {
			errors[`action.${i}.type`] = { code: 'actionTypeRequired' };
			return;
		}
		for (const key of draft.requiredConfigKeys?.(action.type) ?? []) {
			const value = action.config?.[key];
			const empty =
				value === undefined ||
				value === null ||
				(typeof value === 'string' && !value.trim()) ||
				(Array.isArray(value) && value.length === 0);
			if (empty) errors[`action.${i}.${key}`] = { code: 'fieldRequired' };
		}
		if (action.condition.mode !== 'always') {
			if (!action.condition.option) {
				errors[`action.${i}.condition`] = { code: 'conditionOptionRequired' };
			} else if (
				!draft.options.some(
					(o) => normalizeOptionName(o.name) === action.condition.option
				) &&
				!isSubcommandCondition(action.condition.option, draft.options)
			) {
				errors[`action.${i}.condition`] = { code: 'conditionOptionMissing' };
			}
		}
	});

	if (draft.responseType === 'message' && String(draft.responseContent).length > 2000) {
		errors.reply = { code: 'replyTooLong', params: { max: 2000 } };
	}
	if (draft.responseType === 'embed' && String(draft.embedDescription).length > 4096) {
		errors.reply = { code: 'embedTooLong', params: { max: 4096 } };
	}

	return errors;
}

/** Which editor section a validation key belongs to, so the section can show a badge. */
export function sectionForKey(key: string): 'basics' | 'options' | 'actions' | 'reply' {
	if (key === 'name' || key === 'description') return 'basics';
	if (key === 'options' || key.startsWith('option.')) return 'options';
	if (key.startsWith('action.')) return 'actions';
	return 'reply';
}

// --- Preview ---------------------------------------------------------------

export interface PreviewOption {
	name: string;
	required: boolean;
	type: number;
	description: string;
}

/** The options as Discord shows them in the picker: named only, required first. */
export function previewOptions(options: OptionDraft[]): PreviewOption[] {
	return requiredFirst(
		options
			.filter((o) => normalizeOptionName(o.name))
			.map((o) => ({
				name: normalizeOptionName(o.name),
				required: o.required && !isContainerType(o.type),
				type: toDiscordType(o.type),
				description: o.description,
			}))
	);
}

const SAMPLE_VALUES: Record<string, string> = {
	'user.mention': '@You',
	'user.name': 'you',
	'user.id': '123456789012345678',
	'target.mention': '@Someone',
	'target.name': 'someone',
	'target.id': '234567890123456789',
	'target_message.id': '345678901234567890',
	'target_message.content': 'the message you right-clicked',
	'target_message.author_id': '234567890123456789',
	'target_message.author_name': 'someone',
	'channel.mention': '#general',
	'channel.name': 'general',
	'channel.id': '456789012345678901',
	'voice_channel.mention': '#Lounge',
	'server.name': 'Your Server',
};

/**
 * Fill `{placeholders}` in reply text with sample values, so the preview reads
 * like a real reply. Option placeholders show the option name in angle brackets;
 * anything unknown is left as written.
 */
export function fillSampleVariables(text: string, options: OptionDraft[] = []): string {
	return String(text ?? '').replace(/\{([^{}]+)\}/g, (whole, key: string) => {
		const k = key.trim();
		if (k in SAMPLE_VALUES) return SAMPLE_VALUES[k];
		if (k.startsWith('option.')) {
			const rest = k.slice('option.'.length);
			const mention = rest.endsWith('_mention');
			const optName = mention ? rest.slice(0, -'_mention'.length) : rest;
			if (options.some((o) => normalizeOptionName(o.name) === optName)) {
				return mention ? `@${optName}` : `<${optName}>`;
			}
		}
		return whole;
	});
}

export interface MarkdownSegment {
	text: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	code?: boolean;
}

/**
 * A tiny Discord-markdown tokenizer for the preview: bold, italic, underline
 * and inline code. It returns plain segments (never HTML), so the preview can
 * render them as ordinary text nodes.
 */
export function tokenizeMarkdown(text: string): MarkdownSegment[] {
	const source = String(text ?? '');
	const out: MarkdownSegment[] = [];
	const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*)/g;
	let last = 0;
	for (const m of source.matchAll(re)) {
		const at = m.index ?? 0;
		if (at > last) out.push({ text: source.slice(last, at) });
		const token = m[0];
		if (token.startsWith('`')) out.push({ text: token.slice(1, -1), code: true });
		else if (token.startsWith('**')) out.push({ text: token.slice(2, -2), bold: true });
		else if (token.startsWith('__')) out.push({ text: token.slice(2, -2), underline: true });
		else out.push({ text: token.slice(1, -1), italic: true });
		last = at + token.length;
	}
	if (last < source.length) out.push({ text: source.slice(last) });
	return out;
}
