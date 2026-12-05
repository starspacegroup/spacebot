<script lang="ts">
	/**
	 * The settings of one action, drawn from its `configSchema`.
	 *
	 * Field names are unchanged from the old editor (`action_config.<index>.<key>`), so
	 * the server keeps reading the same form. `config` is bound to the action's state;
	 * the parent has already run it through `initActionConfig`.
	 */
	import ChannelSelector from '$lib/components/ChannelSelector.svelte';
	import RoleSelector from '$lib/components/RoleSelector.svelte';
	import UserSelector from '$lib/components/UserSelector.svelte';
	import EmojiSelector from '$lib/components/EmojiSelector.svelte';
	import DiscordMessageEditor from '$lib/components/DiscordMessageEditor.svelte';
	import ButtonEditor from '$lib/components/ButtonEditor.svelte';
	import { getTranslator } from '$lib/i18n.js';
	import {
		isFieldVisible,
		optionValues,
		userSourceValue,
		type FieldSchema,
	} from '$lib/automation/editor.js';

	interface ColorRule {
		variable?: string;
		operator?: string;
		value?: string;
		color?: string;
	}

	let {
		config = $bindable(),
		index,
		schema,
		errors = {},
		guildId,
		channels,
		roles,
		emojis,
		webhooks = [],
		githubRepositories = [],
		eventTypes = {},
		eventCategories = {},
		filterTypes = {},
		actionTypes = {},
		templateVariables = {},
		userSources = [],
	}: {
		config: Record<string, any>;
		index: number;
		schema: Record<string, FieldSchema>;
		/** Messages keyed by config key. */
		errors?: Record<string, string>;
		guildId: string;
		channels: any;
		roles: any;
		emojis: any;
		webhooks?: Array<{ id: string; name: string; method: string }>;
		githubRepositories?: string[];
		eventTypes?: Record<string, any>;
		eventCategories?: Record<string, any>;
		filterTypes?: Record<string, any>;
		actionTypes?: Record<string, any>;
		templateVariables?: any;
		userSources?: Array<{ value: string; label: string; description?: string }>;
	} = $props();

	const tr = getTranslator();

	// --- Conditional embed colours -----------------------------------------
	function getColorRules(configKey: string): ColorRule[] {
		try {
			const v = config[configKey];
			if (Array.isArray(v)) return v;
			if (typeof v === 'string' && v) return JSON.parse(v);
		} catch {
			/* unreadable stored rules read as none */
		}
		return [];
	}

	function updateColorRule(configKey: string, i: number, field: string, value: any) {
		const rules = getColorRules(configKey);
		rules[i] = { ...rules[i], [field]: value };
		config[configKey] = [...rules];
	}

	function removeColorRule(configKey: string, i: number) {
		const rules = getColorRules(configKey);
		rules.splice(i, 1);
		config[configKey] = [...rules];
	}

	function addColorRule(configKey: string) {
		config[configKey] = [
			...getColorRules(configKey),
			{ variable: '', operator: 'equals', value: '', color: '#57F287' },
		];
	}

	function filterOptions(filterKey: string) {
		return optionValues(filterTypes?.[filterKey]).filter(
			(o) => o.value !== 'any' && o.value !== 'ALL'
		);
	}

	function ruleValueOptions(variable: string | undefined) {
		switch (variable) {
			case 'trigger.event':
				return Object.keys(eventTypes || {})
					.sort()
					.map((e) => ({ value: e, label: e.replace(/_/g, ' ') }));
			case 'trigger.category':
				return Object.entries(eventCategories || {}).map(([key, info]: [string, any]) => ({
					value: key,
					label: info?.name || key,
				}));
			case 'github.action':
				return filterOptions('github_action');
			case 'github.conclusion':
				return filterOptions('github_workflow_conclusion');
			case 'github.status':
				return [
					'queued',
					'in_progress',
					'completed',
					'requested',
					'waiting',
					'pending',
				].map((v) => ({ value: v, label: v.replace('_', ' ') }));
			case 'github.repo':
				return githubRepositories.map((r) => ({ value: r, label: r }));
			default:
				return [];
		}
	}

	function ruleValueOptionsWithCurrent(variable: string | undefined, current: any) {
		const options = ruleValueOptions(variable);
		if (!current || options.some((o) => o.value === current)) return options;
		return [{ value: current, label: `${current} (custom)` }, ...options];
	}

	function usesValueSelect(rule: ColorRule) {
		const op = rule?.operator || 'equals';
		return (
			(op === 'equals' || op === 'not_equals') && ruleValueOptions(rule?.variable).length > 0
		);
	}

	const fid = (key: string) => `cfg_${index}_${key}`;
	const fname = (key: string) => `action_config.${index}.${key}`;
</script>

{#each Object.entries(schema) as [key, field] (key)}
	{#if isFieldVisible(field, config)}
		{@const err = errors[key]}
		<div class="field" class:invalid={!!err}>
			{#if field.type === 'boolean'}
				<label class="check">
					<input
						type="checkbox"
						name={fname(key)}
						value="true"
						bind:checked={config[key]}
					/>
					<span>{field.label}</span>
				</label>
			{:else}
				<label for={fid(key)}>
					{field.label}
					{#if field.required}<span class="req" title={tr('automations.required')}>*</span
						>{/if}
				</label>
			{/if}

			{#if field.type === 'text'}
				{#if field.supportsVariables}
					<DiscordMessageEditor
						name={fname(key)}
						required={false}
						bind:value={config[key]}
						{channels}
						{roles}
						{templateVariables}
						placeholder={tr('automations.messagePlaceholder')}
						rows={4}
					/>
				{:else}
					<textarea id={fid(key)} name={fname(key)} rows="3" bind:value={config[key]}
					></textarea>
				{/if}
			{:else if field.type === 'number'}
				<input
					type="number"
					id={fid(key)}
					name={fname(key)}
					min="0"
					max={field.max || 999999}
					placeholder={field.placeholder || ''}
					bind:value={config[key]}
				/>
			{:else if field.type === 'boolean'}
				<!-- drawn above -->
			{:else if field.type === 'color'}
				<div class="color-row">
					<input
						type="color"
						id={fid(key)}
						name={fname(key)}
						value={config[key] || field.default || '#5865F2'}
						oninput={(e) => (config[key] = (e.target as HTMLInputElement).value)}
					/>
					<code>{config[key] || field.default || '#5865F2'}</code>
				</div>
			{:else if field.type === 'color_rules'}
				<input type="hidden" name={fname(key)} value={JSON.stringify(getColorRules(key))} />
				<div class="rules">
					{#each getColorRules(key) as rule, ri (ri)}
						<div class="rule">
							<input
								type="color"
								aria-label={tr('automations.rule.color')}
								value={rule.color || '#5865F2'}
								oninput={(e) =>
									updateColorRule(
										key,
										ri,
										'color',
										(e.target as HTMLInputElement).value
									)}
							/>
							<span class="rule-word">{tr('automations.rule.if')}</span>
							<select
								value={rule.variable || ''}
								onchange={(e) =>
									updateColorRule(
										key,
										ri,
										'variable',
										(e.target as HTMLSelectElement).value
									)}
							>
								<option value="" disabled>{tr('automations.rule.pickField')}</option
								>
								<optgroup label={tr('automations.rule.trigger')}>
									<option value="trigger.event"
										>{tr('automations.rule.eventType')}</option
									>
									<option value="trigger.category"
										>{tr('automations.rule.eventCategory')}</option
									>
								</optgroup>
								<optgroup label={tr('automations.rule.actor')}>
									<option value="user.name"
										>{tr('automations.rule.actorName')}</option
									>
									<option value="user.id">{tr('automations.rule.actorId')}</option
									>
								</optgroup>
								<optgroup label={tr('automations.rule.channel')}>
									<option value="channel.name"
										>{tr('automations.rule.channelName')}</option
									>
								</optgroup>
								<optgroup label="GitHub">
									<option value="github.action">action</option>
									<option value="github.conclusion">conclusion</option>
									<option value="github.repo">repo</option>
									<option value="github.branch">branch</option>
									<option value="github.status">status</option>
								</optgroup>
							</select>
							<select
								value={rule.operator || 'equals'}
								onchange={(e) =>
									updateColorRule(
										key,
										ri,
										'operator',
										(e.target as HTMLSelectElement).value
									)}
							>
								<option value="equals">{tr('automations.rule.is')}</option>
								<option value="not_equals">{tr('automations.rule.isNot')}</option>
								<option value="contains">{tr('automations.rule.contains')}</option>
								<option value="starts_with"
									>{tr('automations.rule.startsWith')}</option
								>
								<option value="ends_with">{tr('automations.rule.endsWith')}</option>
							</select>
							{#if usesValueSelect(rule)}
								<select
									value={rule.value || ''}
									onchange={(e) =>
										updateColorRule(
											key,
											ri,
											'value',
											(e.target as HTMLSelectElement).value
										)}
								>
									<option value="">{tr('automations.rule.pickValue')}</option>
									{#each ruleValueOptionsWithCurrent(rule.variable, rule.value) as opt (opt.value)}
										<option value={opt.value}>{opt.label}</option>
									{/each}
								</select>
							{:else}
								<input
									type="text"
									placeholder={tr('automations.rule.valuePlaceholder')}
									value={rule.value || ''}
									oninput={(e) =>
										updateColorRule(
											key,
											ri,
											'value',
											(e.target as HTMLInputElement).value
										)}
								/>
							{/if}
							<button
								type="button"
								class="icon-btn"
								aria-label={tr('automations.rule.remove')}
								onclick={() => removeColorRule(key, ri)}>✕</button
							>
						</div>
					{/each}
					{#if getColorRules(key).length === 0}
						<p class="hint">{tr('automations.rule.none')}</p>
					{/if}
					<button
						type="button"
						class="btn btn-secondary btn-sm"
						onclick={() => addColorRule(key)}
					>
						+ {tr('automations.rule.add')}
					</button>
				</div>
			{:else if field.type === 'channel_multi'}
				<ChannelSelector
					{channels}
					name={fname(key)}
					placeholder={tr('automations.pickChannels')}
					multiple={true}
					showAllOption={field.showAllOption}
					allOptionLabel={field.allOptionLabel || 'All Text Channels'}
					bind:value={config[key]}
				/>
			{:else if field.type === 'channel'}
				<ChannelSelector
					{channels}
					name={fname(key)}
					placeholder={tr('automations.pickChannel')}
					bind:value={config[key]}
				/>
			{:else if field.type === 'roles'}
				<RoleSelector
					{roles}
					name={fname(key)}
					bind:value={config[key]}
					multiple={true}
					placeholder={tr('automations.pickRoles')}
				/>
			{:else if field.type === 'role'}
				<RoleSelector
					{roles}
					name={fname(key)}
					bind:value={config[key]}
					placeholder={tr('automations.pickRole')}
				/>
			{:else if field.type === 'select'}
				<select id={fid(key)} name={fname(key)} bind:value={config[key]}>
					{#each optionValues(field) as opt (opt.value)}
						<option value={opt.value}>{opt.label}</option>
					{/each}
				</select>
			{:else if field.type === 'user_source'}
				<select id={fid(key)} bind:value={config[key]}>
					<option value="">{tr('automations.pickUser')}</option>
					{#each userSources as source (source.value)}
						<option value={source.value} title={source.description}
							>{source.label}</option
						>
					{/each}
				</select>
				{#if config[key] === 'specific_user'}
					<div class="sub">
						<UserSelector
							{guildId}
							name={fname(`${key}_specific_id`)}
							multiple={false}
							showAnyOption={false}
							placeholder={tr('automations.pickMember')}
							bind:value={config[`${key}_specific_id`]}
						/>
					</div>
				{/if}
				<input type="hidden" name={fname(key)} value={userSourceValue(config, key)} />
			{:else if field.type === 'emoji'}
				<EmojiSelector
					{emojis}
					name={fname(key)}
					placeholder={tr('automations.pickEmoji')}
					bind:value={config[key]}
				/>
			{:else if field.type === 'webhook'}
				<select id={fid(key)} name={fname(key)} bind:value={config[key]}>
					<option value="">{tr('automations.pickWebhook')}</option>
					{#each webhooks as webhook (webhook.id)}
						<option value={webhook.id}>{webhook.name} ({webhook.method})</option>
					{/each}
				</select>
				{#if webhooks.length === 0}
					<p class="hint warn">
						{tr('automations.noWebhooks')}
						<a href="/admin/{guildId}/settings">{tr('automations.addWebhooks')}</a>
					</p>
				{/if}
			{:else if field.type === 'json'}
				<textarea
					id={fid(key)}
					name={fname(key)}
					placeholder={'{"key": "value"}'}
					rows="4"
					class="code"
					bind:value={config[key]}></textarea>
			{:else if field.type === 'button_rows'}
				<input type="hidden" name={fname(key)} value={JSON.stringify(config[key] || [])} />
				<ButtonEditor
					bind:value={config[key]}
					{actionTypes}
					{templateVariables}
					{channels}
					{roles}
					{emojis}
					{guildId}
					{userSources}
				/>
			{:else}
				<input
					type="text"
					id={fid(key)}
					name={fname(key)}
					placeholder={field.placeholder || ''}
					bind:value={config[key]}
				/>
			{/if}

			{#if field.description && field.type !== 'boolean'}
				<p class="hint">{field.description}</p>
			{/if}
			{#if err}
				<p class="error" role="alert">{err}</p>
			{/if}
		</div>
	{/if}
{/each}

<style>
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
	}

	label {
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-text-secondary);
	}

	.req {
		color: var(--color-danger);
	}

	.check {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		font-weight: 500;
		color: var(--color-text);
		cursor: pointer;
	}

	.check input {
		width: 1.1rem;
		height: 1.1rem;
		accent-color: var(--color-primary);
	}

	.field.invalid :global(input:not([type='checkbox']):not([type='color'])),
	.field.invalid :global(select),
	.field.invalid :global(textarea) {
		border-color: var(--color-danger);
	}

	.hint {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}

	.hint.warn {
		color: var(--color-warning);
	}

	.error {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-danger);
	}

	.code {
		font-family: ui-monospace, monospace;
		font-size: 0.85rem;
	}

	.sub {
		margin-top: 0.4rem;
	}

	.color-row {
		display: flex;
		align-items: center;
		gap: 0.6rem;
	}

	.color-row input[type='color'],
	.rule input[type='color'] {
		width: 2.5rem;
		height: 2.25rem;
		padding: 2px;
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.rules {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		align-items: flex-start;
	}

	.rule {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem;
		width: 100%;
	}

	.rule select,
	.rule input[type='text'] {
		flex: 1 1 8rem;
		min-width: 0;
	}

	.rule-word {
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.icon-btn {
		background: none;
		border: 1px solid var(--color-border);
		color: var(--color-text-muted);
		border-radius: var(--radius-md);
		width: 2rem;
		height: 2rem;
		cursor: pointer;
	}

	.icon-btn:hover {
		color: var(--color-danger);
		border-color: var(--color-danger);
	}

	input[type='text'],
	input[type='number'],
	select,
	textarea {
		width: 100%;
		padding: 0.6rem 0.8rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text);
		font-size: 1rem;
		font-family: inherit;
		min-width: 0;
	}

	textarea {
		resize: vertical;
		min-height: 3.5rem;
	}

	input:focus,
	select:focus,
	textarea:focus {
		outline: none;
		border-color: var(--color-primary);
		box-shadow: var(--focus-ring);
	}
</style>
