<script lang="ts">
	/**
	 * The automation editor, shared by the "new" and "edit" pages.
	 *
	 * It lays an automation out as a flow — when, only if, then — with a sentence at
	 * the top that always says what the automation does. The form it posts is the
	 * one the server has always parsed (see lib/automation/editor.ts), so nothing
	 * stored changes shape.
	 */
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import ChannelSelector from '$lib/components/ChannelSelector.svelte';
	import RoleSelector from '$lib/components/RoleSelector.svelte';
	import RepositorySelector from '$lib/components/RepositorySelector.svelte';
	import UserSelector from '$lib/components/UserSelector.svelte';
	import TimeWindowsEditor from '$lib/components/TimeWindowsEditor.svelte';
	import BotCommandSelector from '$lib/components/BotCommandSelector.svelte';
	import Switch from '$lib/components/Switch.svelte';
	import ActionConfigFields from './ActionConfigFields.svelte';
	import {
		fetchChannelsWithCache,
		fetchRolesWithCache,
		fetchEmojisWithCache,
	} from '$lib/discord/cache.js';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';
	import { log } from '$lib/log.js';
	import {
		availableFilterKeys,
		BOT_COMMAND_FILTER_KEYS,
		changeActionType,
		hasBotCommandTrigger,
		hasErrors,
		nameLookup,
		normalizeStoredFilters,
		normalizeTriggers,
		optionValues,
		parseStoredActions,
		pruneInapplicableFilters,
		relativeTime,
		serializeFilters,
		summarize,
		validateAutomation,
		type EditorAction,
		type EditorMeta,
	} from '$lib/automation/editor.js';

	let {
		data,
		form = $bindable(),
		mode,
		fromTemplate = false,
	}: {
		data: Record<string, any>;
		form?: any;
		mode: 'new' | 'edit';
		fromTemplate?: boolean;
	} = $props();

	const tr = getTranslator();
	const guildId: string = untrack(() => data.selectedGuildId);
	const stored = untrack(() => data.automation ?? null);
	const meta: EditorMeta = $derived({
		eventTypes: data.eventTypes ?? {},
		actionTypes: data.actionTypes ?? {},
		filterTypes: data.filterTypes ?? {},
	});

	// --- Server data the pickers share (fetched once) ----------------------
	let sharedChannels = $state<any>(null);
	let sharedRoles = $state<any>(null);
	let sharedEmojis = $state<any>(null);
	$effect(() => {
		let cancelled = false;
		fetchChannelsWithCache(guildId)
			.then((c) => !cancelled && (sharedChannels = c))
			.catch((e) => {
				log.error('Error loading channels:', e);
				sharedChannels = [];
			});
		fetchRolesWithCache(guildId)
			.then((r) => !cancelled && (sharedRoles = r))
			.catch((e) => {
				log.error('Error loading roles:', e);
				sharedRoles = [];
			});
		fetchEmojisWithCache(guildId)
			.then((x) => !cancelled && (sharedEmojis = x))
			.catch((e) => {
				log.error('Error loading emojis:', e);
				sharedEmojis = [];
			});
		return () => (cancelled = true);
	});

	// --- Editable state -----------------------------------------------------
	type UiAction = EditorAction & { uid: number; open: boolean };
	let uidCounter = 0;
	const withUi = (a: EditorAction, open = true): UiAction => ({ ...a, uid: ++uidCounter, open });

	let name = $state(untrack(() => stored?.name ?? form?.values?.name ?? ''));
	let description = $state(untrack(() => stored?.description ?? form?.values?.description ?? ''));
	let triggers = $state<string[]>(
		untrack(() =>
			normalizeTriggers(
				stored?.trigger_events?.length ? stored.trigger_events : stored?.trigger_event
			)
		)
	);
	const filters = $state<Record<string, string>>(
		untrack(() => {
			const all = normalizeStoredFilters(stored?.trigger_filters, data.filterTypes);
			for (const k of BOT_COMMAND_FILTER_KEYS) delete all[k];
			return all;
		})
	);
	const storedBot = untrack(() => normalizeStoredFilters(stored?.trigger_filters));
	let botActive = $state(
		untrack(
			() => !!(storedBot.target_bot_id || storedBot.command_name || storedBot.command_result)
		)
	);
	let botValue = $state(storedBot.target_bot_id ?? '');
	let commandValue = $state(storedBot.command_name ?? '');
	let resultValue = $state(storedBot.command_result ?? 'any');
	let actions = $state<UiAction[]>(
		untrack(() => parseStoredActions(stored, data.actionTypes).map((a) => withUi(a, false)))
	);
	let enabled = $state(untrack(() => stored?.enabled ?? true));
	let toggling = $state(false);

	let showTriggerPicker = $state(untrack(() => triggers.length === 0));
	let showConditionMenu = $state(false);
	let eventSearch = $state('');
	let actionSearch = $state('');
	let showErrors = $state(false);
	let isSubmitting = $state(false);
	let showDeleteConfirm = $state(false);

	// --- Derived ------------------------------------------------------------
	const userSources = $derived(
		(['actor', 'target', 'specific_user'] as const).map((value) => ({
			value,
			label: tr(`automations.user.${value}`),
			description: data.userSources?.[value]?.description,
		}))
	);

	const names = $derived(nameLookup(sharedChannels, sharedRoles));
	const botOn = $derived(botActive && hasBotCommandTrigger(triggers));
	const summary = $derived(
		summarize(
			{
				name,
				triggers,
				filters,
				actions,
				bot: botOn
					? { bot: botValue, command: commandValue, result: resultValue }
					: undefined,
			},
			meta,
			names,
			tr
		)
	);
	const issues = $derived(validateAutomation({ name, triggers, filters, actions }, meta, tr));
	const blocked = $derived(hasErrors(issues));

	const filterKeys = $derived(availableFilterKeys(data.filterTypes ?? {}, triggers));
	const addable = $derived(filterKeys.filter((k) => !(k in filters)));
	const canAddBot = $derived(hasBotCommandTrigger(triggers) && !botActive);
	const activeFilterKeys = $derived(Object.keys(filters));
	const isApplicable = (key: string) =>
		!(key in (data.filterTypes ?? {})) || filterKeys.includes(key);

	/** What is posted for `filter.*`: applicable, non-blank conditions only. */
	const postedFilters = $derived.by(() => {
		const out = serializeFilters(
			pruneInapplicableFilters(filters, data.filterTypes ?? {}, triggers)
		);
		if (botOn) {
			if (botValue) out.target_bot_id = botValue;
			if (commandValue) out.command_name = commandValue;
			if (resultValue) out.command_result = resultValue;
		}
		return out;
	});

	const eventsByCategory = $derived.by(() => {
		const q = eventSearch.toLowerCase().trim();
		const grouped: Record<string, Array<{ type: string; description?: string }>> = {};
		for (const [type, info] of Object.entries<any>(data.eventTypes ?? {})) {
			if (
				q &&
				!type.toLowerCase().includes(q) &&
				!info.description?.toLowerCase().includes(q) &&
				!info.category?.toLowerCase().includes(q)
			)
				continue;
			(grouped[info.category] ??= []).push({ type, description: info.description });
		}
		return grouped;
	});

	const actionChoices = $derived.by(() => {
		const q = actionSearch.toLowerCase().trim();
		return Object.entries<any>(data.actionTypes ?? {}).filter(
			([key, info]) =>
				!q ||
				key.toLowerCase().includes(q) ||
				info.name?.toLowerCase().includes(q) ||
				info.description?.toLowerCase().includes(q)
		);
	});

	const category = (key: string) =>
		data.eventCategories?.[key] ?? { name: key, icon: '📌', color: '#888' };

	function msgFor(path: string, any = false): string | undefined {
		const hit = issues.find((i) => i.path === path && (any || i.severity === 'error'));
		return hit && (showErrors || hit.severity === 'warning') ? hit.message : undefined;
	}

	function actionErrors(i: number): Record<string, string> {
		const out: Record<string, string> = {};
		for (const issue of issues) {
			if (!issue.path.startsWith(`actions.${i}.`)) continue;
			if (issue.severity === 'error' && !showErrors) continue;
			out[issue.path.slice(`actions.${i}.`.length)] ??= issue.message;
		}
		return out;
	}

	// --- Triggers -----------------------------------------------------------
	function toggleTrigger(type: string) {
		triggers = triggers.includes(type)
			? triggers.filter((t) => t !== type)
			: [...triggers, type];
	}

	// --- Conditions ---------------------------------------------------------
	const ALL_OPTION_KEYS = ['channel_id', 'voice_from_channel_id', 'voice_to_channel_id'];

	function addCondition(key: string) {
		const info = data.filterTypes?.[key];
		const first = optionValues(info)[0]?.value;
		filters[key] = info?.type === 'select' ? String(info.default ?? first ?? '') : '';
		showConditionMenu = false;
	}

	function removeCondition(key: string) {
		delete filters[key];
	}

	// --- Actions ------------------------------------------------------------
	function addAction() {
		for (const a of actions) a.open = false;
		actions = [...actions, withUi({ type: '', config: {} })];
	}

	function chooseActionType(index: number, type: string) {
		const next = changeActionType(actions[index], type, data.actionTypes);
		actions[index] = { ...actions[index], ...next };
	}

	function moveAction(index: number, delta: number) {
		const to = index + delta;
		if (to < 0 || to >= actions.length) return;
		const copy = [...actions];
		[copy[index], copy[to]] = [copy[to], copy[index]];
		actions = copy;
	}

	function removeAction(index: number) {
		actions = actions.filter((_, i) => i !== index);
	}

	// --- Enable switch (edit) ----------------------------------------------
	function submitToggle() {
		return async ({ result }: { result: any }) => {
			toggling = false;
			if (result.type === 'success') {
				toast.success(result.data?.message ?? '');
				await invalidateAll();
			} else {
				enabled = !enabled;
				toast.error(result.data?.error ?? tr('automations.toggleFailed'));
			}
		};
	}

	function onSubmit({ cancel }: { cancel: () => void }) {
		if (blocked) {
			cancel();
			showErrors = true;
			queueMicrotask(() =>
				document
					.querySelector('[data-invalid="true"]')
					?.scrollIntoView({ behavior: 'smooth', block: 'center' })
			);
			return;
		}
		isSubmitting = true;
		return async ({ result }: { result: any }) => {
			isSubmitting = false;
			if (result.type === 'redirect') {
				await goto(result.location, { invalidateAll: true });
			} else if (result.type === 'success' && result.data?.id) {
				await goto(`/admin/${guildId}/automations/${result.data.id}`, {
					invalidateAll: true,
				});
			} else if (result.type === 'failure') {
				form = result.data;
			}
		};
	}

	const issueCount = $derived(issues.filter((i) => i.severity === 'error').length);
	const warnCount = $derived(issues.filter((i) => i.severity === 'warning').length);
	const lastRun = $derived(
		stored ? relativeTime(stored.last_triggered_at, new Date(), tr) : null
	);
	const runs: any[] = $derived(data.recentRuns ?? []);
</script>

<div class="editor app-page">
	<a class="back" href="/admin/{guildId}/automations">← {tr('automations.back')}</a>

	<header class="head">
		<div>
			<h1>{mode === 'new' ? tr('automations.newTitle') : tr('automations.editTitle')}</h1>
			<p class="sub">{mode === 'new' ? tr('automations.newSub') : name}</p>
		</div>

		{#if mode === 'edit'}
			<form
				method="POST"
				action="/admin/{guildId}/automations?/toggle"
				use:enhance={() => {
					toggling = true;
					enabled = !enabled;
					return submitToggle();
				}}
				class="power"
			>
				<input type="hidden" name="id" value={stored.public_id || stored.id} />
				<!-- The form data is read before the enhance callback flips `enabled`, so send the value the click asks for. -->
				<input type="hidden" name="enabled" value={!enabled} />
				<button
					type="submit"
					class="switch"
					class:on={enabled}
					role="switch"
					aria-checked={enabled}
					disabled={toggling}
				>
					<span class="track"><span class="thumb"></span></span>
					<span class="switch-text">
						<strong>{enabled ? tr('automations.on') : tr('automations.off')}</strong>
						<small>{tr('automations.switchNow')}</small>
					</span>
				</button>
			</form>
		{/if}
	</header>

	{#if fromTemplate}
		<p class="note">{tr('automations.fromTemplate')}</p>
	{/if}

	{#if form?.error}
		<div class="banner" role="alert">{form.error}</div>
	{/if}

	{#if mode === 'new' && data.templates?.length}
		<details class="templates" open={triggers.length === 0 && actions.length === 0}>
			<summary>{tr('automations.startFromTemplate')}</summary>
			<div class="chips">
				{#each data.templates as t (t.id)}
					<form method="POST" action="/admin/{guildId}/automations/templates?/use">
						<input type="hidden" name="template" value={t.id} />
						<button type="submit" class="chip" title={t.description}>{t.name}</button>
					</form>
				{/each}
				<a class="chip ghost" href="/admin/{guildId}/automations/templates"
					>{tr('automations.seeAllTemplates')}</a
				>
			</div>
		</details>
	{/if}

	<form
		class="layout"
		method="POST"
		action={mode === 'edit' ? '?/update' : undefined}
		use:enhance={onSubmit}
		novalidate
	>
		<input type="hidden" name="guild_id" value={guildId} />
		{#each triggers as t (t)}
			<input type="hidden" name="trigger_events[]" value={t} />
		{/each}
		{#each Object.entries(postedFilters) as [k, v] (k)}
			<input type="hidden" name="filter.{k}" value={v} />
		{/each}
		{#if mode === 'new'}
			<input type="hidden" name="start_enabled" value={enabled ? 'true' : 'false'} />
		{/if}

		<div class="side">
			<!-- The sentence -->
			<aside class="summary" aria-live="polite" class:incomplete={summary.incomplete}>
				<span class="summary-label">{tr('automations.inPlainWords')}</span>
				<p>{summary.sentence}</p>
			</aside>

			<!-- Name -->
			<section class="card">
				{#if mode === 'new'}
					<Switch bind:checked={enabled} label={tr('automations.startOn')} />
				{/if}
				<div class="field" data-invalid={!!msgFor('name')}>
					<label for="name">{tr('automations.name')} <span class="req">*</span></label>
					<input
						id="name"
						name="name"
						type="text"
						bind:value={name}
						placeholder={tr('automations.namePlaceholder')}
						aria-invalid={!!msgFor('name')}
						autocomplete="off"
					/>
					{#if msgFor('name')}<p class="error" role="alert">{msgFor('name')}</p>{/if}
				</div>
				<div class="field">
					<label for="description">{tr('automations.description')}</label>
					<textarea
						id="description"
						name="description"
						rows="2"
						bind:value={description}
						placeholder={tr('automations.descriptionPlaceholder')}></textarea>
				</div>
			</section>
		</div>

		<div class="body">
			<ol class="flow">
				<!-- WHEN -->
				<li class="step">
					<div class="marker when">1</div>
					<section class="card" data-invalid={!!msgFor('triggers')}>
						<div class="step-head">
							<div>
								<h2>{tr('automations.when')}</h2>
								<p class="hint">{tr('automations.whenHint')}</p>
							</div>
							<button
								type="button"
								class="btn btn-secondary btn-sm"
								onclick={() => (showTriggerPicker = !showTriggerPicker)}
								aria-expanded={showTriggerPicker}
							>
								{showTriggerPicker
									? tr('automations.done')
									: `+ ${tr('automations.addEvent')}`}
							</button>
						</div>

						{#if triggers.length === 0}
							<p class="empty">{tr('automations.noTriggers')}</p>
						{:else}
							<ul class="pills">
								{#each triggers as t (t)}
									{@const info = data.eventTypes?.[t]}
									{@const cat = category(info?.category)}
									<li class="pill" style="--cat: {cat.color}">
										<span aria-hidden="true">{info?.icon ?? cat.icon}</span>
										<span class="pill-text"
											><strong>{t.replace(/_/g, ' ')}</strong>
											{#if info?.description}<small>{info.description}</small
												>{/if}</span
										>
										<button
											type="button"
											class="x"
											aria-label={tr('automations.remove')}
											onclick={() => toggleTrigger(t)}>✕</button
										>
									</li>
								{/each}
							</ul>
						{/if}
						{#if msgFor('triggers')}<p class="error" role="alert">
								{msgFor('triggers')}
							</p>{/if}
						{#each issues.filter((i) => i.path === 'triggers' && i.severity === 'warning') as w (w.message)}
							<p class="warn">{w.message}</p>
						{/each}

						{#if showTriggerPicker}
							<div class="picker">
								<input
									type="search"
									bind:value={eventSearch}
									placeholder={tr('automations.searchEvents')}
									aria-label={tr('automations.searchEvents')}
								/>
								<div class="picker-scroll">
									{#each Object.entries(eventsByCategory) as [cat, events] (cat)}
										{@const c = category(cat)}
										<div class="cat">
											<h4>
												<span style="color: {c.color}">{c.icon}</span>
												{c.name}
											</h4>
											<div class="options">
												{#each events as ev (ev.type)}
													<label
														class="option"
														class:selected={triggers.includes(ev.type)}
													>
														<input
															type="checkbox"
															checked={triggers.includes(ev.type)}
															onchange={() => toggleTrigger(ev.type)}
														/>
														<span class="option-text">
															<strong
																>{ev.description ||
																	ev.type.replace(
																		/_/g,
																		' '
																	)}</strong
															>
															<small
																>{ev.type.replace(/_/g, ' ')}</small
															>
														</span>
													</label>
												{/each}
											</div>
										</div>
									{:else}
										<p class="empty">
											{tr('automations.noEventsFound', {
												query: eventSearch,
											})}
										</p>
									{/each}
								</div>
							</div>
						{/if}
					</section>
				</li>

				<!-- ONLY IF -->
				<li class="step">
					<div class="marker cond">2</div>
					<section class="card">
						<div class="step-head">
							<div>
								<h2>
									{tr('automations.onlyIf')}
									<span class="opt">{tr('automations.optional')}</span>
								</h2>
								<p class="hint">{tr('automations.onlyIfHint')}</p>
							</div>
							{#if triggers.length > 0 && (addable.length > 0 || canAddBot)}
								<button
									type="button"
									class="btn btn-secondary btn-sm"
									onclick={() => (showConditionMenu = !showConditionMenu)}
									aria-expanded={showConditionMenu}
								>
									{showConditionMenu
										? tr('automations.done')
										: `+ ${tr('automations.addCondition')}`}
								</button>
							{/if}
						</div>

						{#if triggers.length === 0}
							<p class="empty">{tr('automations.chooseEventFirst')}</p>
						{:else if activeFilterKeys.length === 0 && !botOn && !botActive}
							<p class="empty">{tr('automations.noConditions')}</p>
						{/if}

						{#if showConditionMenu}
							<div class="menu">
								{#if canAddBot}
									<button
										type="button"
										class="menu-item"
										onclick={() => {
											botActive = true;
											showConditionMenu = false;
										}}
									>
										<strong>{tr('automations.botCommand')}</strong>
										<small>{tr('automations.botCommandHint')}</small>
									</button>
								{/if}
								{#each addable as key (key)}
									<button
										type="button"
										class="menu-item"
										onclick={() => addCondition(key)}
									>
										<strong>{data.filterTypes[key].label}</strong>
										<small>{data.filterTypes[key].description}</small>
									</button>
								{/each}
							</div>
						{/if}

						{#if botActive}
							<div class="cond-row" class:dim={!hasBotCommandTrigger(triggers)}>
								<div class="cond-head">
									<strong>{tr('automations.botCommand')}</strong>
									<button
										type="button"
										class="x"
										aria-label={tr('automations.remove')}
										onclick={() => (botActive = false)}>✕</button
									>
								</div>
								{#if !hasBotCommandTrigger(triggers)}
									<p class="warn">{tr('automations.cond.notApplicable')}</p>
								{/if}
								<BotCommandSelector
									bind:botValue
									bind:commandValue
									bind:resultValue
									botName="ui.bot"
									commandName="ui.command"
									resultName="ui.result"
								/>
							</div>
						{/if}

						{#each activeFilterKeys as key (key)}
							{@const info = data.filterTypes?.[key]}
							{@const err = msgFor(`filters.${key}`)}
							<div
								class="cond-row"
								class:dim={!isApplicable(key)}
								data-invalid={!!msgFor(`filters.${key}`)}
							>
								<div class="cond-head">
									<label for="f_{key}"
										><strong>{info?.label ?? key}</strong></label
									>
									<button
										type="button"
										class="x"
										aria-label={tr('automations.remove')}
										onclick={() => removeCondition(key)}>✕</button
									>
								</div>
								{#if !isApplicable(key)}
									<p class="warn">{tr('automations.cond.notApplicable')}</p>
								{/if}
								{#if info?.type === 'channel'}
									{#if info.voiceOnly || (triggers.length > 0 && triggers.every( (t) => t.startsWith('VOICE_') ))}
										<ChannelSelector
											{guildId}
											typeFilter="voice,stage"
											name="ui.filter.{key}"
											placeholder={info.description}
											multiple={true}
											showAllOption={ALL_OPTION_KEYS.includes(key)}
											bind:value={filters[key]}
										/>
									{:else}
										<ChannelSelector
											channels={sharedChannels}
											name="ui.filter.{key}"
											placeholder={info.description}
											multiple={true}
											showAllOption={ALL_OPTION_KEYS.includes(key)}
											bind:value={filters[key]}
										/>
									{/if}
								{:else if info?.type === 'role'}
									<RoleSelector
										roles={sharedRoles}
										name="ui.filter.{key}"
										placeholder={info.description}
										multiple={true}
										showAnyOption={key === 'actor_has_role' ||
											key === 'target_has_role'}
										bind:value={filters[key]}
									/>
								{:else if info?.type === 'user'}
									<UserSelector
										{guildId}
										name="ui.filter.{key}"
										placeholder={info.description}
										multiple={true}
										showAnyOption={key === 'actor_id'}
										bind:value={filters[key]}
									/>
								{:else if info?.type === 'select'}
									<select id="f_{key}" bind:value={filters[key]}>
										{#each optionValues(info) as o (o.value)}
											<option value={o.value}>{o.label}</option>
										{/each}
									</select>
								{:else if info?.type === 'time_windows'}
									<TimeWindowsEditor
										name="ui.filter.{key}"
										value={filters[key]}
										onchange={(s) => (filters[key] = s)}
									/>
								{:else if key === 'github_repo'}
									<RepositorySelector
										repositories={data.githubRepositories || []}
										name="ui.filter.{key}"
										placeholder={info?.description}
										multiple={true}
										showAnyOption={true}
										bind:value={filters[key]}
									/>
								{:else}
									<input
										id="f_{key}"
										type={info?.type === 'number' ? 'number' : 'text'}
										min={info?.type === 'number' ? 0 : undefined}
										placeholder={info?.description}
										bind:value={filters[key]}
										aria-invalid={!!err}
									/>
								{/if}
								{#if info?.description && info.type !== 'select'}
									<p class="hint">{info.description}</p>
								{/if}
								{#if err}<p class="error" role="alert">{err}</p>{/if}
								{#each issues.filter((i) => i.path === `filters.${key}` && i.severity === 'warning') as w (w.message)}
									<p class="warn">{w.message}</p>
								{/each}
							</div>
						{/each}
					</section>
				</li>

				<!-- THEN -->
				<li class="step">
					<div class="marker then">3</div>
					<section class="card" data-invalid={!!msgFor('actions')}>
						<div class="step-head">
							<div>
								<h2>{tr('automations.then')}</h2>
								<p class="hint">{tr('automations.thenHint')}</p>
							</div>
							<button
								type="button"
								class="btn btn-secondary btn-sm"
								onclick={addAction}
							>
								+ {tr('automations.addAction')}
							</button>
						</div>

						{#if actions.length === 0}
							<p class="empty">{tr('automations.noActions')}</p>
						{/if}
						{#if msgFor('actions')}<p class="error" role="alert">
								{msgFor('actions')}
							</p>{/if}

						{#each actions as action, i (action.uid)}
							{@const info = data.actionTypes?.[action.type]}
							{@const aerr = actionErrors(i)}
							<div
								class="action"
								data-invalid={Object.keys(aerr).some((k) => !!aerr[k]) &&
									showErrors}
							>
								<input type="hidden" name="action_type[]" value={action.type} />
								<div class="action-head">
									<button
										type="button"
										class="action-title"
										onclick={() => (action.open = !action.open)}
										aria-expanded={action.open}
									>
										<span class="num">{i + 1}</span>
										<span aria-hidden="true">{info?.icon ?? '⚡'}</span>
										<span class="action-name">
											<strong
												>{info?.name ??
													tr('automations.chooseAction')}</strong
											>
											{#if !action.open && summary.actions[i]}<small
													>{summary.actions[i]}</small
												>{/if}
										</span>
										<span class="caret" aria-hidden="true"
											>{action.open ? '▾' : '▸'}</span
										>
									</button>
									<div class="action-tools">
										<button
											type="button"
											class="tool"
											disabled={i === 0}
											aria-label={tr('automations.moveUp')}
											onclick={() => moveAction(i, -1)}>↑</button
										>
										<button
											type="button"
											class="tool"
											disabled={i === actions.length - 1}
											aria-label={tr('automations.moveDown')}
											onclick={() => moveAction(i, 1)}>↓</button
										>
										<button
											type="button"
											class="tool danger"
											aria-label={tr('automations.remove')}
											onclick={() => removeAction(i)}>✕</button
										>
									</div>
								</div>

								<div class="action-body" hidden={!action.open}>
									{#if !action.type}
										{#if Object.keys(data.actionTypes ?? {}).length > 8}
											<input
												type="search"
												bind:value={actionSearch}
												placeholder={tr('automations.searchActions')}
												aria-label={tr('automations.searchActions')}
											/>
										{/if}
										<div class="tiles">
											{#each actionChoices as [key, ai] (key)}
												<button
													type="button"
													class="tile"
													onclick={() => chooseActionType(i, key)}
												>
													<span class="tile-icon" aria-hidden="true"
														>{ai.icon}</span
													>
													<strong>{ai.name}</strong>
													<small>{ai.description}</small>
												</button>
											{/each}
										</div>
										{#if aerr.type}<p class="error" role="alert">
												{aerr.type}
											</p>{/if}
									{:else}
										<p class="hint">{info?.description}</p>
										<button
											type="button"
											class="link"
											onclick={() => {
												actions[i] = {
													...actions[i],
													type: '',
													config: {},
												};
											}}>{tr('automations.changeAction')}</button
										>
										{#if aerr.type}<p class="warn">{aerr.type}</p>{/if}
										<div class="fields">
											<ActionConfigFields
												bind:config={action.config}
												index={i}
												schema={info?.configSchema ?? {}}
												errors={aerr}
												{guildId}
												channels={sharedChannels}
												roles={sharedRoles}
												emojis={sharedEmojis}
												webhooks={data.webhooks ?? []}
												githubRepositories={data.githubRepositories ?? []}
												eventTypes={data.eventTypes}
												eventCategories={data.eventCategories}
												filterTypes={data.filterTypes}
												actionTypes={data.actionTypes}
												templateVariables={data.templateVariables}
												{userSources}
											/>
										</div>
									{/if}
								</div>
							</div>
						{/each}
					</section>
				</li>
			</ol>

			{#if mode === 'edit'}
				<section class="card stats">
					<h2>{tr('automations.activity')}</h2>
					<p class="hint">
						{tr('automations.timesRun', { count: stored.trigger_count || 0 })}
						·
						{lastRun
							? tr('automations.lastRun', { when: lastRun })
							: tr('automations.neverRun')}
					</p>
					{#if runs.length > 0}
						<ul class="runs">
							{#each runs as run (run.id)}
								<li class:fail={!run.success}>
									<span class="dot" aria-hidden="true"
										>{run.success ? '✓' : '✕'}</span
									>
									<span class="run-event"
										>{String(run.trigger_event ?? '').replace(/_/g, ' ')}</span
									>
									<span class="run-when"
										>{relativeTime(run.created_at, new Date(), tr) ??
											run.created_at}</span
									>
									{#if run.error_message}<span class="run-err"
											>{run.error_message}</span
										>{/if}
								</li>
							{/each}
						</ul>
						<a class="link" href="/admin/{guildId}/automations?logs=1"
							>{tr('automations.allLogs')}</a
						>
					{/if}
				</section>
			{/if}
		</div>

		<div class="bar">
			<div class="bar-info" aria-live="polite">
				{#if issueCount > 0}
					<span class="bad">{tr('automations.issues', { count: issueCount })}</span>
				{:else if warnCount > 0}
					<span class="meh">{tr('automations.warnings', { count: warnCount })}</span>
				{:else}
					<span class="good">{tr('automations.looksGood')}</span>
				{/if}
			</div>
			<div class="bar-buttons">
				{#if mode === 'edit'}
					<button
						type="button"
						class="btn btn-danger-outline"
						onclick={() => (showDeleteConfirm = true)}
					>
						{tr('automations.delete')}
					</button>
				{/if}
				<a class="btn btn-secondary" href="/admin/{guildId}/automations"
					>{tr('automations.cancel')}</a
				>
				<button type="submit" class="btn btn-primary" disabled={isSubmitting}>
					{isSubmitting
						? tr('automations.saving')
						: mode === 'new'
							? tr('automations.create')
							: tr('automations.save')}
				</button>
			</div>
		</div>
	</form>

	{#if showDeleteConfirm}
		<div
			class="overlay"
			role="presentation"
			onclick={() => (showDeleteConfirm = false)}
			onkeydown={(e) => e.key === 'Escape' && (showDeleteConfirm = false)}
		>
			<div
				class="dialog"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="del-title"
				tabindex="-1"
				onclick={(e) => e.stopPropagation()}
				onkeydown={(e) => e.stopPropagation()}
			>
				<h3 id="del-title">{tr('automations.deleteTitle')}</h3>
				<p>{tr('automations.deleteBody', { name })}</p>
				<div class="dialog-buttons">
					<button class="btn btn-secondary" onclick={() => (showDeleteConfirm = false)}
						>{tr('automations.cancel')}</button
					>
					<form
						method="POST"
						action="?/delete"
						use:enhance={() => {
							isSubmitting = true;
							return async ({ result }) => {
								isSubmitting = false;
								if (result.type === 'redirect')
									await goto(result.location, { invalidateAll: true });
								else if (result.type === 'failure') {
									form = result.data;
									showDeleteConfirm = false;
								}
							};
						}}
					>
						<input type="hidden" name="guild_id" value={guildId} />
						<button type="submit" class="btn btn-danger" disabled={isSubmitting}
							>{tr('automations.delete')}</button
						>
					</form>
				</div>
			</div>
		</div>
	{/if}
</div>

<style>
	.editor {
		padding-bottom: calc(var(--space-12) * 2);
	}

	/* Narrow screens: the wrappers vanish, so the sentence stays sticky over the whole form. */
	.side,
	.body {
		display: contents;
	}

	@media (min-width: 1200px) {
		.layout {
			display: grid;
			grid-template-columns: 24rem minmax(0, 1fr);
			gap: var(--space-4);
			align-items: start;
		}
		.side,
		.body {
			display: block;
			min-width: 0;
		}
		.side {
			position: sticky;
			top: var(--space-4);
		}
		.side .summary {
			position: static;
		}
	}

	@media (min-width: 1600px) {
		.flow {
			display: grid;
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			grid-template-rows: auto 1fr;
			column-gap: var(--space-4);
			align-items: start;
		}
		.flow > .step:nth-child(2)::before {
			display: none;
		}
		.flow > .step:nth-child(3) {
			grid-area: 1 / 2 / span 2;
		}
	}

	.back {
		display: inline-block;
		margin-bottom: 0.75rem;
		font-size: 0.875rem;
		color: var(--color-text-muted);
		text-decoration: none;
	}

	.back:hover {
		color: var(--color-text);
	}

	.head {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	@media (min-width: 640px) {
		.head {
			flex-direction: row;
			align-items: flex-start;
			justify-content: space-between;
		}
	}

	h1 {
		margin: 0;
		font-size: 1.5rem;
	}

	.sub {
		margin: 0.25rem 0 0;
		color: var(--color-text-muted);
		overflow-wrap: anywhere;
	}

	h2 {
		margin: 0;
		font-size: 1.05rem;
	}

	.opt {
		font-size: 0.75rem;
		font-weight: 500;
		color: var(--color-text-muted);
	}

	.hint {
		margin: 0.125rem 0 0;
		font-size: 0.82rem;
		color: var(--color-text-muted);
	}

	.note,
	.banner {
		padding: 0.75rem 1rem;
		border-radius: var(--radius-md);
		font-size: 0.9rem;
		margin: 0 0 1rem;
	}

	.note {
		background: var(--color-info-soft);
	}

	.banner {
		background: var(--color-danger-soft);
		color: var(--color-danger);
	}

	/* Power switch */
	.switch {
		display: inline-flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		color: var(--color-text);
		cursor: pointer;
		text-align: left;
	}

	.switch-text {
		display: flex;
		flex-direction: column;
		line-height: 1.2;
	}

	.switch-text small {
		color: var(--color-text-muted);
		font-size: 0.72rem;
	}

	.track {
		position: relative;
		flex: none;
		width: 44px;
		height: 24px;
		border-radius: 12px;
		background: var(--color-border-strong);
		transition: background var(--transition-normal);
	}

	.thumb {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 20px;
		height: 20px;
		border-radius: 50%;
		background: white;
		transition: transform var(--transition-normal);
	}

	.switch.on .track {
		background: var(--color-success);
	}

	.switch.on .thumb {
		transform: translateX(20px);
	}

	.switch:disabled {
		opacity: 0.6;
	}

	/* Templates */
	.templates {
		margin-bottom: 1rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 0.75rem 1rem;
	}

	.templates summary {
		cursor: pointer;
		font-weight: 600;
	}

	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 0.75rem;
	}

	.chip {
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-full);
		border: 1px solid var(--color-border);
		background: var(--color-surface-elevated);
		color: var(--color-text);
		font-size: 0.85rem;
		text-decoration: none;
		cursor: pointer;
	}

	.chip:hover {
		border-color: var(--color-primary);
	}

	.chip.ghost {
		background: none;
		color: var(--color-text-muted);
	}

	/* Summary */
	.summary {
		position: sticky;
		top: 0;
		z-index: 5;
		margin: 0 0 1rem;
		padding: 0.75rem 1rem;
		background: var(--color-primary-soft);
		border: 1px solid var(--color-primary);
		border-radius: var(--radius-lg);
		backdrop-filter: blur(8px);
	}

	.summary.incomplete {
		border-style: dashed;
	}

	.summary-label {
		display: block;
		font-size: 0.7rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--color-primary);
	}

	.summary p {
		margin: 0.25rem 0 0;
		font-size: 1rem;
		line-height: 1.45;
		overflow-wrap: anywhere;
	}

	/* Cards and flow */
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		margin-bottom: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		min-width: 0;
	}

	.card[data-invalid='true'] {
		border-color: var(--color-danger);
	}

	.flow {
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.step {
		position: relative;
	}

	.marker {
		display: none;
	}

	@media (min-width: 640px) {
		.step {
			padding-left: 2.75rem;
		}

		.step::before {
			content: '';
			position: absolute;
			left: 0.95rem;
			top: 1.9rem;
			bottom: -1.2rem;
			width: 2px;
			background: var(--color-border);
		}

		.step:last-child::before {
			display: none;
		}

		.marker {
			display: grid;
			place-items: center;
			position: absolute;
			left: 0;
			top: 0.7rem;
			width: 1.9rem;
			height: 1.9rem;
			border-radius: 50%;
			font-weight: 700;
			font-size: 0.85rem;
			color: white;
		}

		.marker.when {
			background: var(--color-info);
		}

		.marker.cond {
			background: var(--color-warning);
		}

		.marker.then {
			background: var(--color-success);
		}
	}

	.step-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
	}

	.empty {
		margin: 0;
		padding: 0.75rem;
		text-align: center;
		color: var(--color-text-muted);
		font-size: 0.9rem;
		border: 1px dashed var(--color-border-strong);
		border-radius: var(--radius-md);
	}

	/* Fields */
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	label {
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-text-secondary);
	}

	.req {
		color: var(--color-danger);
	}

	.field[data-invalid='true'] input,
	.cond-row[data-invalid='true'] input,
	.cond-row[data-invalid='true'] :global(.selector-trigger) {
		border-color: var(--color-danger);
	}

	.error {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-danger);
	}

	.warn {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-warning);
	}

	/* Trigger pills */
	.pills {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.pill {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		border-left: 4px solid var(--cat);
		background: var(--color-surface-elevated);
	}

	.pill-text {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-width: 0;
		font-size: 0.88rem;
	}

	.pill-text small,
	.option-text small,
	.menu-item small,
	.tile small,
	.action-name small {
		color: var(--color-text-muted);
		font-size: 0.76rem;
		font-weight: 400;
	}

	.x {
		background: none;
		border: none;
		color: var(--color-text-muted);
		cursor: pointer;
		font-size: 0.95rem;
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius-sm);
	}

	.x:hover {
		color: var(--color-danger);
		background: var(--color-danger-soft);
	}

	/* Event picker */
	.picker {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-background-alt);
	}

	.picker-scroll {
		max-height: 22rem;
		overflow: auto;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.cat h4 {
		margin: 0 0 0.25rem;
		font-size: 0.8rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-text-muted);
	}

	.options {
		display: grid;
		gap: 0.25rem;
		grid-template-columns: 1fr;
	}

	@media (min-width: 720px) {
		.options {
			grid-template-columns: 1fr 1fr;
		}
	}

	.option {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		cursor: pointer;
		font-weight: 400;
	}

	.option.selected {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}

	.option input {
		width: 1.05rem;
		height: 1.05rem;
		accent-color: var(--color-primary);
		flex: none;
	}

	.option-text {
		display: flex;
		flex-direction: column;
		min-width: 0;
		font-size: 0.86rem;
		color: var(--color-text);
	}

	/* Conditions */
	.menu {
		display: grid;
		gap: 0.25rem;
		max-height: 18rem;
		overflow: auto;
		padding: 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-background-alt);
	}

	@media (min-width: 720px) {
		.menu {
			grid-template-columns: 1fr 1fr;
		}
	}

	.menu-item,
	.tile {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.125rem;
		text-align: left;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		color: var(--color-text);
		cursor: pointer;
	}

	.menu-item:hover,
	.tile:hover {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}

	.cond-row {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.75rem;
		border: 1px solid var(--color-border);
		border-left: 4px solid var(--color-warning);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		min-width: 0;
	}

	.cond-row.dim {
		opacity: 0.75;
	}

	.cond-head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.5rem;
	}

	/* Actions */
	.action {
		border: 1px solid var(--color-border);
		border-left: 4px solid var(--color-success);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		min-width: 0;
	}

	.action[data-invalid='true'] {
		border-color: var(--color-danger);
	}

	.action-head {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		padding-right: 0.5rem;
	}

	.action-title {
		flex: 1;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		padding: 0.75rem 0.75rem;
		background: none;
		border: none;
		color: var(--color-text);
		cursor: pointer;
		text-align: left;
	}

	.num {
		display: grid;
		place-items: center;
		flex: none;
		width: 1.5rem;
		height: 1.5rem;
		border-radius: 50%;
		background: var(--color-success-soft);
		font-size: 0.78rem;
		font-weight: 700;
	}

	.action-name {
		display: flex;
		flex-direction: column;
		min-width: 0;
		flex: 1;
	}

	.action-name small {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.caret {
		color: var(--color-text-muted);
	}

	.action-tools {
		display: flex;
		gap: 0.25rem;
	}

	.tool {
		width: 2rem;
		height: 2rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		background: var(--color-surface);
		color: var(--color-text-muted);
		cursor: pointer;
	}

	.tool:disabled {
		opacity: 0.35;
		cursor: default;
	}

	.tool.danger:hover {
		color: var(--color-danger);
		border-color: var(--color-danger);
	}

	.action-body {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 0.25rem 0.75rem 0.75rem;
	}

	.action-body[hidden] {
		display: none;
	}

	.tiles {
		display: grid;
		gap: 0.5rem;
		grid-template-columns: 1fr;
		max-height: 24rem;
		overflow: auto;
	}

	@media (min-width: 560px) {
		.tiles {
			grid-template-columns: 1fr 1fr;
		}
	}

	@media (min-width: 900px) {
		.tiles {
			grid-template-columns: 1fr 1fr 1fr;
		}
	}

	.tile-icon {
		font-size: 1.2rem;
	}

	.fields {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.link {
		align-self: flex-start;
		background: none;
		border: none;
		padding: 0;
		color: var(--color-primary);
		font-size: 0.82rem;
		cursor: pointer;
		text-decoration: underline;
	}

	/* Activity */
	.runs {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.85rem;
	}

	.runs li {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.5rem;
		align-items: baseline;
	}

	.runs .dot {
		color: var(--color-success);
		font-weight: 700;
	}

	.runs .fail .dot,
	.run-err {
		color: var(--color-danger);
	}

	.run-when {
		color: var(--color-text-muted);
		margin-left: auto;
	}

	/* Save bar */
	.bar {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 20;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		background: var(--color-surface);
		border-top: 1px solid var(--color-border);
		box-shadow: var(--shadow-lg);
	}

	@media (min-width: 640px) {
		.bar {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}
	}

	.bar-info {
		font-size: 0.85rem;
	}

	.bad {
		color: var(--color-danger);
	}

	.meh {
		color: var(--color-warning);
	}

	.good {
		color: var(--color-success);
	}

	.bar-buttons {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
		flex-wrap: wrap;
	}

	.bar-buttons .btn {
		flex: 1 1 auto;
		text-align: center;
		justify-content: center;
	}

	@media (min-width: 640px) {
		.bar-buttons .btn {
			flex: 0 0 auto;
		}
	}

	/* Delete dialog */
	.overlay {
		position: fixed;
		inset: 0;
		z-index: 50;
		display: grid;
		place-items: center;
		padding: 1rem;
		background: var(--color-overlay-scrim);
	}

	.dialog {
		width: 100%;
		max-width: 26rem;
		padding: 1.25rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
	}

	.dialog h3 {
		margin: 0 0 0.5rem;
	}

	.dialog-buttons {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
	}

	input[type='text'],
	input[type='number'],
	input[type='search'],
	select,
	textarea {
		width: 100%;
		padding: 0.5rem 0.75rem;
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
