<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import {
		MAX_CHOICES,
		MAX_OPTIONS,
		isChoiceUiType,
		isContainerType,
		newOptionDraft,
		normalizeOptionName,
		type OptionDraft,
	} from '$lib/command-editor.js';

	let {
		options = $bindable(),
		types,
		tr,
		err,
		touch,
	}: {
		options: OptionDraft[];
		types: Array<{ value: number; label: string; description: string }>;
		tr: (key: string, params?: Record<string, string | number>) => string;
		err: (key: string) => string;
		touch: (key: string) => void;
	} = $props();

	function typeLabel(value: number): string {
		const key = `cmded.type.${value}`;
		const text = tr(key);
		return text === key ? (types.find((t) => t.value === value)?.label ?? '') : text;
	}

	function add() {
		options = [...options, newOptionDraft()];
	}

	function remove(index: number) {
		options = options.filter((_, i) => i !== index);
	}

	function move(index: number, by: number) {
		const target = index + by;
		if (target < 0 || target >= options.length) return;
		const next = [...options];
		[next[index], next[target]] = [next[target], next[index]];
		options = next;
	}

	function addChoice(option: OptionDraft) {
		option.choices = [...option.choices, { name: '', value: '' }];
	}

	function moveChoice(option: OptionDraft, index: number, by: number) {
		const target = index + by;
		if (target < 0 || target >= option.choices.length) return;
		const next = [...option.choices];
		[next[index], next[target]] = [next[target], next[index]];
		option.choices = next;
	}

	function itemHasError(index: number): boolean {
		return ['name', 'description', 'choices', 'default'].some(
			(k) => !!err(`option.${index}.${k}`)
		);
	}

	/** Required options are listed first in Discord, whatever order they are in here. */
	const hasOrderingSurprise = $derived.by(() => {
		let seenOptional = false;
		for (const o of options) {
			if (isContainerType(o.type)) continue;
			if (!o.required) seenOptional = true;
			else if (seenOptional) return true;
		}
		return false;
	});
</script>

<div class="options">
	{#if options.length === 0}
		<p class="empty">{tr('cmded.options.empty')}</p>
	{/if}

	<div class="list">
		{#each options as option, index (option.uid)}
			{@const locked = isContainerType(option.type)}
			<div class="item" class:has-error={itemHasError(index)} id="option-{index}">
				<div class="item-head">
					<button
						type="button"
						class="item-toggle"
						aria-expanded={option.open}
						onclick={() => (option.open = !option.open)}
					>
						<span class="chev" class:open={option.open} aria-hidden="true">&#9656;</span
						>
						<span class="item-title"
							>{normalizeOptionName(option.name) || tr('cmded.options.unnamed')}</span
						>
						<span class="pill muted"
							>{locked
								? tr('cmded.options.subcommand')
								: typeLabel(option.type)}</span
						>
						{#if option.required && !locked}<span class="pill"
								>{tr('cmded.options.required')}</span
							>{/if}
						{#if itemHasError(index)}<span class="pill warn">{tr('cmded.fixThis')}</span
							>{/if}
					</button>
					<button
						type="button"
						class="btn btn-ghost btn-icon"
						onclick={() => move(index, -1)}
						disabled={index === 0}
						aria-label={tr('cmded.moveUp')}>&uarr;</button
					>
					<button
						type="button"
						class="btn btn-ghost btn-icon"
						onclick={() => move(index, 1)}
						disabled={index === options.length - 1}
						aria-label={tr('cmded.moveDown')}>&darr;</button
					>
					<button
						type="button"
						class="btn btn-ghost btn-icon"
						onclick={() => remove(index)}
						aria-label={tr('cmded.remove')}>&#10005;</button
					>
				</div>

				<!-- Collapsed cards stay in the DOM (just hidden) so they still submit. -->
				<div class="item-body" hidden={!option.open}>
					<input
						type="hidden"
						name="option_extra[]"
						value={JSON.stringify(option.extra ?? {})}
					/>

					{#if locked}
						<input type="hidden" name="option_name[]" value={option.name} />
						<input
							type="hidden"
							name="option_description[]"
							value={option.description}
						/>
						<input type="hidden" name="option_type[]" value={option.type} />
						<input type="hidden" name="option_default[]" value="" />
						<p class="notice">{tr('cmded.options.locked')}</p>
					{:else}
						<div class="row-2">
							<div class="field" class:invalid={err(`option.${index}.name`)}>
								<label for="opt-name-{option.uid}"
									>{tr('cmded.options.name')} <span class="req">*</span></label
								>
								<input
									id="opt-name-{option.uid}"
									type="text"
									name="option_name[]"
									bind:value={option.name}
									placeholder={tr('cmded.options.namePlaceholder')}
									autocomplete="off"
									autocapitalize="off"
									spellcheck="false"
									onblur={() => touch(`option.${index}.name`)}
								/>
								{#if err(`option.${index}.name`)}<p class="err">
										{err(`option.${index}.name`)}
									</p>{:else}
									<p class="hint">{tr('cmded.options.nameHint')}</p>{/if}
							</div>
							<div class="field">
								<label for="opt-type-{option.uid}">{tr('cmded.options.type')}</label
								>
								<select
									id="opt-type-{option.uid}"
									name="option_type[]"
									bind:value={option.type}
								>
									{#each types as t (t.value)}
										<option value={t.value}>{typeLabel(t.value)}</option>
									{/each}
								</select>
								<p class="hint">{tr(`cmded.typeHelp.${option.type}`)}</p>
							</div>
						</div>

						<div class="field" class:invalid={err(`option.${index}.description`)}>
							<label for="opt-desc-{option.uid}"
								>{tr('cmded.options.description')}</label
							>
							<input
								id="opt-desc-{option.uid}"
								type="text"
								name="option_description[]"
								bind:value={option.description}
								placeholder={tr('cmded.options.descriptionPlaceholder')}
								maxlength="100"
								onblur={() => touch(`option.${index}.description`)}
							/>
							{#if err(`option.${index}.description`)}<p class="err">
									{err(`option.${index}.description`)}
								</p>{/if}
						</div>

						<div class="switch-row">
							<Switch
								name=""
								bind:checked={option.required}
								label={tr('cmded.options.requiredLabel')}
								description={tr('cmded.options.requiredHelp')}
							/>
							{#if option.required}<input
									type="hidden"
									name="option_required[]"
									value={index}
								/>{/if}
						</div>

						{#if isChoiceUiType(option.type)}
							<div
								class="field choices"
								class:invalid={err(`option.${index}.choices`)}
							>
								<span class="label">{tr('cmded.options.choices')}</span>
								<p class="hint">{tr('cmded.options.choicesHelp')}</p>
								{#each option.choices as choice, ci (ci)}
									<div class="choice">
										<input
											type="text"
											name="option_choice_name[{index}][]"
											bind:value={choice.name}
											placeholder={tr('cmded.options.choiceName')}
											aria-label={tr('cmded.options.choiceName')}
											maxlength="100"
											onblur={() => touch(`option.${index}.choices`)}
										/>
										<input
											type="text"
											name="option_choice_value[{index}][]"
											bind:value={choice.value}
											placeholder={tr('cmded.options.choiceValue')}
											aria-label={tr('cmded.options.choiceValue')}
											inputmode={option.type === 104 ? 'numeric' : 'text'}
											onblur={() => touch(`option.${index}.choices`)}
										/>
										<div class="choice-actions">
											<button
												type="button"
												class="btn btn-ghost btn-icon"
												disabled={ci === 0}
												onclick={() => moveChoice(option, ci, -1)}
												aria-label={tr('cmded.moveUp')}>&uarr;</button
											>
											<button
												type="button"
												class="btn btn-ghost btn-icon"
												disabled={ci === option.choices.length - 1}
												onclick={() => moveChoice(option, ci, 1)}
												aria-label={tr('cmded.moveDown')}>&darr;</button
											>
											<button
												type="button"
												class="btn btn-ghost btn-icon"
												onclick={() =>
													(option.choices = option.choices.filter(
														(_, j) => j !== ci
													))}
												aria-label={tr('cmded.remove')}>&#10005;</button
											>
										</div>
									</div>
								{/each}
								{#if err(`option.${index}.choices`)}<p class="err">
										{err(`option.${index}.choices`)}
									</p>{/if}
								<button
									type="button"
									class="btn btn-add"
									disabled={option.choices.length >= MAX_CHOICES}
									onclick={() => addChoice(option)}
									>+ {tr('cmded.options.addChoice')}</button
								>
							</div>
						{/if}

						{#if !option.required}
							<details class="more" open={!!option.defaultValue}>
								<summary>{tr('cmded.more')}</summary>
								<div class="more-body">
									<div
										class="field"
										class:invalid={err(`option.${index}.default`)}
									>
										<label for="opt-def-{option.uid}"
											>{tr('cmded.options.default')}</label
										>
										<input
											id="opt-def-{option.uid}"
											type="text"
											name="option_default[]"
											bind:value={option.defaultValue}
											placeholder={tr('cmded.options.defaultPlaceholder')}
											onblur={() => touch(`option.${index}.default`)}
										/>
										{#if err(`option.${index}.default`)}<p class="err">
												{err(`option.${index}.default`)}
											</p>{:else}
											<p class="hint">
												{tr('cmded.options.defaultHelp')}
											</p>{/if}
									</div>
								</div>
							</details>
						{:else}
							<input type="hidden" name="option_default[]" value="" />
						{/if}
					{/if}
				</div>
			</div>
		{/each}
	</div>

	{#if err('options')}<p class="err">{err('options')}</p>{/if}
	{#if hasOrderingSurprise}<p class="hint">{tr('cmded.options.orderNote')}</p>{/if}

	<button
		type="button"
		class="btn btn-add"
		disabled={options.length >= MAX_OPTIONS}
		onclick={add}
	>
		+ {tr('cmded.options.add')}
	</button>
</div>

<style>
	.options,
	.list {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem;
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
	.choices {
		gap: 0.5rem;
	}
	.choice {
		display: grid;
		grid-template-columns: 1fr 1fr auto;
		gap: 0.5rem;
		align-items: center;
	}
	.choice-actions {
		display: flex;
	}
	@media (max-width: 520px) {
		.choice {
			grid-template-columns: 1fr 1fr;
		}
		.choice-actions {
			grid-column: 1 / -1;
			justify-content: flex-end;
		}
	}
</style>
