<script lang="ts">
	import ChannelSelector from '$lib/components/ChannelSelector.svelte';
	import RoleSelector from '$lib/components/RoleSelector.svelte';
	import DiscordMessageEditor from '$lib/components/DiscordMessageEditor.svelte';
	import ButtonEditor from '$lib/components/ButtonEditor.svelte';
	import Switch from '$lib/components/Switch.svelte';
	import {
		SUBCOMMAND_KEY,
		groupNestedOptions,
		isChoiceUiType,
		nestedOptions,
		newActionDraft,
		normalizeOptionName,
		subcommandNames,
		type ActionDraft,
		type OptionDraft,
	} from '$lib/command-editor.js';

	let {
		actions = $bindable(),
		options,
		actionTypes,
		webhooks,
		channels,
		roles,
		templateVariables,
		guildId,
		tr,
		err,
		touch,
	}: {
		actions: ActionDraft[];
		options: OptionDraft[];
		actionTypes: Record<string, any>;
		webhooks: Array<{ id: number | string; name: string; method: string }>;
		channels: any;
		roles: any;
		templateVariables: Record<string, string>;
		guildId: string;
		tr: (key: string, params?: Record<string, string | number>) => string;
		err: (key: string) => string;
		touch: (key: string) => void;
	} = $props();

	function schemaFor(type: string): Record<string, any> {
		if (!type || type === 'NONE') return {};
		return actionTypes[type]?.configSchema || {};
	}

	function add() {
		actions = [...actions, newActionDraft()];
	}
	function remove(i: number) {
		actions = actions.filter((_, idx) => idx !== i);
	}
	function move(i: number, by: number) {
		const t = i + by;
		if (t < 0 || t >= actions.length) return;
		const next = [...actions];
		[next[i], next[t]] = [next[t], next[i]];
		actions = next;
	}

	function changeType(i: number, newType: string) {
		const action = actions[i];
		const config = { ...action.config };
		const schema = schemaFor(newType);
		for (const key of Object.keys(schema)) {
			if (config[key] === undefined) config[key] = '';
			if (
				config[key] === '' &&
				schema[key]?.type === 'channel_multi' &&
				schema[key]?.default
			) {
				config[key] = schema[key].default;
			}
		}
		action.type = newType;
		action.config = config;
	}

	const subcommands = $derived(subcommandNames(options));
	const nested = $derived(groupNestedOptions(nestedOptions(options)));
	const topLevelNames = $derived(new Set(options.map((o) => normalizeOptionName(o.name))));

	function conditionChoices(optionName: string) {
		if (optionName === SUBCOMMAND_KEY) {
			return subcommands.map((name) => ({ value: name, label: name }));
		}
		const option = options.find((o) => normalizeOptionName(o.name) === optionName);
		if (!option) return [];
		if (option.type === 5) {
			return [
				{ value: 'true', label: tr('cmded.actions.true') },
				{ value: 'false', label: tr('cmded.actions.false') },
			];
		}
		if (isChoiceUiType(option.type)) {
			return option.choices
				.filter((c) => c.value)
				.map((c) => ({ value: c.value, label: c.name || c.value }));
		}
		return [];
	}

	// Sources an action can read a user / a number from: the invoker, or the command's own options.
	const userSources = $derived.by(() => {
		const sources = [
			{
				value: 'invoker',
				label: tr('cmded.actions.invoker'),
				description: tr('cmded.actions.invokerHelp'),
			},
		];
		for (const opt of options) {
			if (opt.type === 6 && opt.name) {
				sources.push({
					value: `option:${normalizeOptionName(opt.name)}`,
					label: tr('cmded.actions.fromOption', { name: opt.name }),
					description: opt.description || '',
				});
			}
		}
		for (const opt of nested) {
			// A top-level option of the same name is already listed above.
			if (opt.type === 6 && !topLevelNames.has(normalizeOptionName(opt.name))) {
				sources.push({
					value: `option:${normalizeOptionName(opt.name)}`,
					label: tr('cmded.actions.fromOption', {
						name: `${opt.name} (${opt.parents.join(', ')})`,
					}),
					description: opt.description,
				});
			}
		}
		return sources;
	});

	const numberOptions = $derived([
		...options
			.filter((o) => (o.type === 4 || o.type === 10) && o.name)
			.map((o) => ({
				value: `option:${normalizeOptionName(o.name)}`,
				label: o.name,
				description: o.description,
			})),
		// Options inside a subcommand (e.g. /room create limit) are read the same way.
		...nested
			.filter(
				(o) =>
					(o.type === 4 || o.type === 10) &&
					!topLevelNames.has(normalizeOptionName(o.name))
			)
			.map((o) => ({
				value: `option:${normalizeOptionName(o.name)}`,
				label: `${o.name} (${o.parents.join(', ')})`,
				description: o.description,
			})),
	]);

	const isOptionRef = (v: unknown) => typeof v === 'string' && v.startsWith('option:');
	const staticValue = (v: unknown) => (isOptionRef(v) || v == null ? '' : v);

	function itemHasError(i: number): boolean {
		const prefix = `action.${i}.`;
		const keys = [`${prefix}type`, `${prefix}condition`];
		for (const k of Object.keys(schemaFor(actions[i].type))) keys.push(prefix + k);
		return keys.some((k) => !!err(k));
	}

	function summary(action: ActionDraft): string {
		if (action.condition.mode === 'always') return '';
		const o = action.condition.option || '…';
		return action.condition.mode === 'if_equals'
			? tr('cmded.actions.summaryIf', { option: o, value: action.condition.value || '…' })
			: tr('cmded.actions.summaryIfNot', { option: o, value: action.condition.value || '…' });
	}
</script>

<div class="actions">
	{#if actions.length === 0}
		<p class="empty">{tr('cmded.actions.empty')}</p>
	{/if}

	{#each actions as action, index (action.uid)}
		{@const info = actionTypes[action.type]}
		{@const schema = schemaFor(action.type)}
		<div class="item" class:has-error={itemHasError(index)} id="action-{index}">
			<div class="item-head">
				<button
					type="button"
					class="item-toggle"
					aria-expanded={action.open}
					onclick={() => (action.open = !action.open)}
				>
					<span class="chev" class:open={action.open} aria-hidden="true">&#9656;</span>
					<span class="pill muted">{index + 1}</span>
					<span class="item-title"
						>{#if info}{info.icon} {info.name}{:else}{tr(
								'cmded.actions.chooseType'
							)}{/if}</span
					>
					{#if summary(action)}<span class="pill">{summary(action)}</span>{/if}
					{#if itemHasError(index)}<span class="pill warn">{tr('cmded.fixThis')}</span
						>{/if}
				</button>
				<button
					type="button"
					class="btn btn-ghost btn-icon"
					disabled={index === 0}
					onclick={() => move(index, -1)}
					aria-label={tr('cmded.moveUp')}>&uarr;</button
				>
				<button
					type="button"
					class="btn btn-ghost btn-icon"
					disabled={index === actions.length - 1}
					onclick={() => move(index, 1)}
					aria-label={tr('cmded.moveDown')}>&darr;</button
				>
				<button
					type="button"
					class="btn btn-ghost btn-icon"
					onclick={() => remove(index)}
					aria-label={tr('cmded.remove')}>&#10005;</button
				>
			</div>

			<div class="item-body" hidden={!action.open}>
				<input type="hidden" name="action_type[]" value={action.type} />

				<div class="field" class:invalid={err(`action.${index}.type`)}>
					<label for="action-type-{action.uid}"
						>{tr('cmded.actions.type')} <span class="req">*</span></label
					>
					<select
						id="action-type-{action.uid}"
						value={action.type}
						onchange={(e) => changeType(index, e.currentTarget.value)}
						onblur={() => touch(`action.${index}.type`)}
					>
						<option value="">{tr('cmded.actions.chooseType')}</option>
						{#each Object.entries(actionTypes) as [key, t] (key)}
							<option value={key}>{t.icon} {t.name}</option>
						{/each}
					</select>
					{#if err(`action.${index}.type`)}<p class="err">
							{err(`action.${index}.type`)}
						</p>
					{:else if info?.description}<p class="hint">{info.description}</p>{/if}
				</div>

				{#if action.type}
					<div class="config">
						{#each Object.entries(schema) as [key, config] (key)}
							{@const fid = `config-${action.uid}-${key}`}
							{@const fname = `action_config.${index}.${key}`}
							{@const fkey = `action.${index}.${key}`}
							<div class="field" class:invalid={err(fkey)}>
								<label for={fid}
									>{config.label}{#if config.required}
										<span class="req">*</span>{/if}</label
								>
								{#if config.type === 'text'}
									{#if config.supportsVariables}
										<DiscordMessageEditor
											name={fname}
											required={config.required}
											bind:value={action.config[key]}
											{channels}
											{roles}
											{templateVariables}
											placeholder={tr('cmded.reply.messagePlaceholder')}
											rows={4}
										/>
									{:else}
										<textarea
											id={fid}
											name={fname}
											rows="3"
											bind:value={action.config[key]}
											onblur={() => touch(fkey)}></textarea>
									{/if}
								{:else if config.type === 'number'}
									<input
										id={fid}
										type="number"
										name={fname}
										bind:value={action.config[key]}
										min="0"
										max={config.max || 999999}
										placeholder={config.placeholder || ''}
										onblur={() => touch(fkey)}
									/>
								{:else if config.type === 'number_source'}
									{@const usingOption = isOptionRef(action.config[key])}
									<div class="source">
										<div
											class="source-toggle"
											role="group"
											aria-label={config.label}
										>
											<button
												type="button"
												class="seg"
												class:on={!usingOption}
												onclick={() => (action.config[key] = '')}
												>{tr('cmded.actions.fixedNumber')}</button
											>
											<button
												type="button"
												class="seg"
												class:on={usingOption}
												disabled={numberOptions.length === 0}
												onclick={() =>
													(action.config[key] =
														numberOptions[0]?.value || '')}
												>{tr('cmded.actions.fromOptionShort')}</button
											>
										</div>
										{#if usingOption}
											<select
												id={fid}
												name={fname}
												bind:value={action.config[key]}
											>
												<option value=""
													>{tr('cmded.actions.pickOption')}</option
												>
												{#each numberOptions as o (o.value)}
													<option value={o.value}>{o.label}</option>
												{/each}
											</select>
										{:else}
											<input
												id={fid}
												type="number"
												name={fname}
												value={staticValue(action.config[key])}
												oninput={(e) =>
													(action.config[key] = e.currentTarget.value)}
												min="0"
												max={config.max || 999999}
												placeholder={config.placeholder || ''}
											/>
										{/if}
									</div>
									{#if numberOptions.length === 0}<p class="hint">
											{tr('cmded.actions.numberOptionTip')}
										</p>{/if}
								{:else if config.type === 'boolean'}
									<div class="switch-row">
										<Switch
											name={fname}
											value="true"
											checked={action.config[key] === 'true' ||
												action.config[key] === true ||
												(action.config[key] === '' && !!config.default)}
											label={tr('cmded.actions.enable')}
										/>
									</div>
								{:else if config.type === 'channel_multi'}
									<ChannelSelector
										{channels}
										name={fname}
										required={config.required}
										placeholder={tr('cmded.actions.pickChannels')}
										multiple={true}
										showAllOption={config.showAllOption}
										allOptionLabel={config.allOptionLabel ||
											tr('cmded.actions.allChannels')}
										bind:value={action.config[key]}
									/>
								{:else if config.type === 'channel'}
									<ChannelSelector
										{channels}
										name={fname}
										required={config.required}
										placeholder={tr('cmded.actions.pickChannel')}
										bind:value={action.config[key]}
									/>
								{:else if config.type === 'role'}
									<RoleSelector
										{roles}
										name={fname}
										required={config.required}
										placeholder={tr('cmded.actions.pickRole')}
										bind:value={action.config[key]}
									/>
								{:else if config.type === 'roles'}
									<RoleSelector
										{roles}
										name={fname}
										required={config.required}
										multiple={true}
										placeholder={tr('cmded.actions.pickRoles')}
										bind:value={action.config[key]}
									/>
								{:else if config.type === 'select'}
									<select id={fid} name={fname} bind:value={action.config[key]}>
										{#each config.options as opt (typeof opt === 'object' ? opt.value : opt)}
											{@const v = typeof opt === 'object' ? opt.value : opt}
											<option value={v} selected={v === config.default}
												>{typeof opt === 'object' ? opt.label : opt}</option
											>
										{/each}
									</select>
								{:else if config.type === 'user_source'}
									<select
										id={fid}
										name={fname}
										bind:value={action.config[key]}
										onblur={() => touch(fkey)}
									>
										<option value="">{tr('cmded.actions.pickUser')}</option>
										{#each userSources as s (s.value)}
											<option value={s.value} title={s.description}
												>{s.label}</option
											>
										{/each}
									</select>
									{#if userSources.length === 1}<p class="hint">
											{tr('cmded.actions.userOptionTip')}
										</p>{/if}
								{:else if config.type === 'webhook'}
									<select
										id={fid}
										name={fname}
										bind:value={action.config[key]}
										onblur={() => touch(fkey)}
									>
										<option value="">{tr('cmded.actions.pickWebhook')}</option>
										{#each webhooks || [] as w (w.id)}
											<option value={w.id}>{w.name} ({w.method})</option>
										{/each}
									</select>
									{#if !webhooks?.length}
										<p class="hint">
											{tr('cmded.actions.noWebhooks')}
											<a href="/admin/{guildId}/settings"
												>{tr('cmded.actions.addWebhooks')}</a
											>
										</p>
									{/if}
								{:else if config.type === 'json'}
									<textarea
										id={fid}
										name={fname}
										placeholder={'{"key": "value"}'}
										rows="4"
										class="code"
										bind:value={action.config[key]}
										onblur={() => touch(fkey)}></textarea>
								{:else if config.type === 'button_rows'}
									<input
										type="hidden"
										name={fname}
										value={JSON.stringify(action.config[key] || [])}
									/>
									<ButtonEditor
										bind:value={action.config[key]}
										{actionTypes}
										{templateVariables}
										{channels}
										{roles}
										{guildId}
										{userSources}
									/>
								{:else}
									<input
										id={fid}
										type="text"
										name={fname}
										bind:value={action.config[key]}
										onblur={() => touch(fkey)}
									/>
								{/if}
								{#if err(fkey)}<p class="err">{err(fkey)}</p>
								{:else if config.description && config.type !== 'text'}<p
										class="hint"
									>
										{config.description}
									</p>{/if}
							</div>
						{/each}
					</div>
				{/if}

				<!-- Run conditions are the advanced part; most actions always run. -->
				<details
					class="more"
					open={action.condition.mode !== 'always' || action.group !== 'default'}
				>
					<summary>{tr('cmded.actions.runRules')}</summary>
					<div class="more-body">
						<div class="field">
							<label for="action-mode-{action.uid}"
								>{tr('cmded.actions.runWhen')}</label
							>
							<select
								id="action-mode-{action.uid}"
								name="action_condition_mode.{index}"
								bind:value={action.condition.mode}
								onchange={() => {
									if (action.condition.mode === 'always') {
										action.condition.option = '';
										action.condition.value = '';
									}
								}}
							>
								<option value="always">{tr('cmded.actions.always')}</option>
								<option value="if_equals">{tr('cmded.actions.ifEquals')}</option>
								<option value="if_not_equals"
									>{tr('cmded.actions.ifNotEquals')}</option
								>
							</select>
						</div>
						{#if action.condition.mode !== 'always'}
							<div class="row-2">
								<div class="field" class:invalid={err(`action.${index}.condition`)}>
									<label for="action-opt-{action.uid}"
										>{tr('cmded.actions.whichOption')}</label
									>
									<select
										id="action-opt-{action.uid}"
										name="action_condition_option.{index}"
										bind:value={action.condition.option}
										onchange={() => {
											const c = conditionChoices(action.condition.option);
											action.condition.value = c.length ? c[0].value : '';
										}}
									>
										<option value="">{tr('cmded.actions.pickOption')}</option>
										{#if subcommands.length}
											<option value={SUBCOMMAND_KEY}
												>{tr('cmded.actions.whichSubcommand')}</option
											>
										{/if}
										{#each options.filter((o) => o.name && o.type !== 1 && o.type !== 2) as o (o.uid)}
											<option value={normalizeOptionName(o.name)}
												>{o.name}</option
											>
										{/each}
									</select>
									{#if err(`action.${index}.condition`)}<p class="err">
											{err(`action.${index}.condition`)}
										</p>{/if}
								</div>
								{#if action.condition.option}
									{@const choices = conditionChoices(action.condition.option)}
									<div class="field">
										<label for="action-val-{action.uid}"
											>{tr('cmded.actions.matchValue')}</label
										>
										{#if choices.length}
											<select
												id="action-val-{action.uid}"
												name="action_condition_value.{index}"
												bind:value={action.condition.value}
											>
												{#each choices as c (c.value)}<option
														value={c.value}>{c.label}</option
													>{/each}
											</select>
										{:else}
											<input
												id="action-val-{action.uid}"
												type="text"
												name="action_condition_value.{index}"
												bind:value={action.condition.value}
											/>
										{/if}
									</div>
								{/if}
							</div>
						{:else}
							<input type="hidden" name="action_condition_option.{index}" value="" />
							<input type="hidden" name="action_condition_value.{index}" value="" />
						{/if}
						<div class="field">
							<label for="action-group-{action.uid}"
								>{tr('cmded.actions.group')}</label
							>
							<input
								id="action-group-{action.uid}"
								type="text"
								name="action_group.{index}"
								bind:value={action.group}
								placeholder="default"
							/>
							<p class="hint">{tr('cmded.actions.groupHelp')}</p>
						</div>
					</div>
				</details>
			</div>
		</div>
	{/each}

	<button type="button" class="btn btn-add" onclick={add}>+ {tr('cmded.actions.add')}</button>
</div>

<style>
	.actions,
	.config {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
	}
	.config {
		gap: 1rem;
	}
	.empty {
		margin: 0;
		padding: 1rem;
		border: 1px dashed var(--color-border-strong);
		border-radius: var(--radius-md);
		color: var(--color-text-muted);
		font-size: 0.875rem;
		text-align: center;
	}
	.code {
		font-family: ui-monospace, monospace;
	}
	.source {
		display: grid;
		gap: 0.5rem;
	}
	.source-toggle {
		display: inline-flex;
		border: 1px solid var(--color-border-strong);
		border-radius: var(--radius-md);
		overflow: hidden;
		width: fit-content;
	}
	.seg {
		min-height: 2.25rem;
		padding: 0 0.85rem;
		border: 0;
		background: var(--color-background);
		color: var(--color-text-secondary);
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
	}
	.seg.on {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
	}
	.seg:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
</style>
