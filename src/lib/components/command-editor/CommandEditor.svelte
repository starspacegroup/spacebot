<script lang="ts">
	import { enhance } from '$app/forms';
	import { beforeNavigate, goto } from '$app/navigation';
	import { onMount, tick, untrack } from 'svelte';
	import Switch from '$lib/components/Switch.svelte';
	import CommandAccessRules from '$lib/components/CommandAccessRules.svelte';
	import DiscordMessageEditor from '$lib/components/DiscordMessageEditor.svelte';
	import CommandOptionsEditor from './CommandOptionsEditor.svelte';
	import CommandActionsEditor from './CommandActionsEditor.svelte';
	import CommandPreview from './CommandPreview.svelte';
	import { getTranslator } from '$lib/i18n.js';
	import { log } from '$lib/log.js';
	import {
		DESCRIPTION_MAX,
		NAME_MAX,
		actionsToDrafts,
		computePermissions,
		embedColorToHex,
		isChoiceUiType,
		normalizeOptionName,
		optionsToDrafts,
		presetForPermission,
		sectionForKey,
		validateCommand,
		type ActionDraft,
		type OptionDraft,
	} from '$lib/command-editor.js';
	import {
		formatEphemeralOptionRef,
		parseEphemeralOptionConditions,
	} from '$lib/command-ephemeral.js';
	import './editor.css';

	const tr = getTranslator();

	const {
		data,
		mode,
		serverError = '',
	}: {
		data: any;
		mode: 'create' | 'edit';
		/** The message from a failed save, if the server sent one. */
		serverError?: string;
	} = $props();

	// The editor is seeded once from the loaded command; later prop changes do not reseed it.
	const initial = untrack(() => data);
	const command = initial.command ?? null;
	const guildId: string = initial.selectedGuildId;
	const isBuiltIn = !!command?.is_built_in;
	const isSuperAdmin = !!initial.isSuperAdmin;
	/** Superadmins editing a built-in choose whether it changes here or everywhere. */
	const canChooseScope = isBuiltIn && isSuperAdmin && initial.canForkBuiltIn !== false;
	/** This command is a server's own copy of a built-in. */
	const isBuiltInCopy = !!initial.isBuiltInCopy;
	let scope = $state('server');
	/** A server admin editing a built-in command may only change who can use it. */
	const permissionsOnly = isBuiltIn && !isSuperAdmin;

	function schemaFor(type: string): Record<string, any> {
		if (!type || type === 'NONE') return {};
		return data.actionTypes[type]?.configSchema || {};
	}

	// ---- Editable state ------------------------------------------------------
	let name = $state(command?.name ?? '');
	let description = $state(command?.description ?? '');
	let ctxMessage = $state(!!command?.context_menu_message);
	let ctxUser = $state(!!command?.context_menu_user);
	let requireVoice = $state(!!command?.require_voice);
	let ephemeral = $state(!!command?.ephemeral);
	let defer = $state(!!command?.defer);
	let responseType = $state<string>(command?.response_type || 'message');
	let responseContent = $state(command?.response_content || '');
	let embedTitle = $state(command?.response_embed?.title || '');
	let embedDescription = $state(command?.response_embed?.description || '');
	let embedColor = $state(embedColorToHex(command?.response_embed?.color));
	let options = $state<OptionDraft[]>(optionsToDrafts(command?.options));
	let actions = $state<ActionDraft[]>(actionsToDrafts(command, schemaFor));

	const initialPreset = presetForPermission(
		command?.default_member_permissions,
		initial.permissionPresets
	);
	let permissionPreset = $state(initialPreset);
	let customPermission = $state<string>(
		initialPreset === 'custom' ? String(command?.default_member_permissions ?? '') : ''
	);
	const computedPermissions = $derived(
		computePermissions(
			permissionPreset,
			customPermission ? [customPermission] : [],
			data.permissionPresets
		)
	);
	const knownFlagValues = $derived(Object.values(data.permissionFlags).map((f: any) => f.value));

	// Per-use privacy: tie the reply's visibility to the command's own options.
	const ephemeralConditions = $state<
		Array<{ name: string; negate: boolean; values: string[] | null }>
	>(
		parseEphemeralOptionConditions(command?.ephemeral_option).map((c: any) => ({
			name: c.name,
			negate: c.negate,
			values: c.values ?? null,
		}))
	);
	const ephemeralOptionValue = $derived(formatEphemeralOptionRef(ephemeralConditions) ?? '');

	const bindableOptions = $derived.by(() => {
		const out: Array<{
			name: string;
			label: string;
			isChoice: boolean;
			choices: Array<{ value: string; label: string }>;
		}> = [];
		for (const opt of options) {
			if (!opt.name) continue;
			const n = normalizeOptionName(opt.name);
			if (opt.type === 5)
				out.push({ name: n, label: opt.name, isChoice: false, choices: [] });
			else if (isChoiceUiType(opt.type)) {
				const choices = opt.choices
					.map((c) => ({ value: c.value.trim(), label: c.name || c.value.trim() }))
					.filter((c) => c.value);
				if (choices.length) out.push({ name: n, label: opt.name, isChoice: true, choices });
			}
		}
		return out;
	});

	function addCondition() {
		const first = bindableOptions[0];
		if (!first) return;
		ephemeralConditions.push({
			name: first.name,
			negate: false,
			values: first.isChoice ? [] : null,
		});
	}
	function setConditionOption(i: number, optName: string) {
		const o = bindableOptions.find((b) => b.name === optName);
		ephemeralConditions[i].name = optName;
		ephemeralConditions[i].values = o?.isChoice ? [] : null;
	}
	function toggleConditionValue(i: number, value: string) {
		const values = ephemeralConditions[i].values || [];
		const at = values.indexOf(value);
		if (at === -1) values.push(value);
		else values.splice(at, 1);
		ephemeralConditions[i].values = values;
	}

	// ---- Template variables --------------------------------------------------
	const templateVariables = $derived.by(() => {
		const vars: Record<string, string> = { ...data.templateVariables };
		delete vars['option.<name>'];
		for (const opt of options) {
			if (!opt.name) continue;
			const n = normalizeOptionName(opt.name);
			vars[`option.${n}`] =
				opt.description || tr('cmded.vars.optionValue', { name: opt.name });
			if (opt.type === 6 || opt.type === 7 || opt.type === 8) {
				vars[`option.${n}_mention`] = tr('cmded.vars.optionMention', { name: opt.name });
			}
		}
		return vars;
	});

	// ---- Guild channels / roles (fetched once, shared by every selector) -----
	let channels = $state<any>(null);
	let roles = $state<any>(null);
	onMount(async () => {
		const load = async (path: string, pick: string, set: (v: any) => void) => {
			try {
				const res = await fetch(`/api/discord/guilds/${guildId}/${path}`);
				if (res.ok) set((await res.json())[pick] || []);
			} catch (e) {
				log.error(`Error fetching ${pick}:`, e);
			}
		};
		await Promise.all([
			load('channels?type=sendable', 'channels', (v) => (channels = v)),
			load('roles', 'roles', (v) => (roles = v)),
		]);
	});

	// ---- Validation ----------------------------------------------------------
	const errors = $derived(
		validateCommand({
			name,
			description,
			options,
			actions,
			responseType,
			responseContent,
			embedTitle,
			embedDescription,
			permissionsOnly,
			requiredConfigKeys: (type) =>
				Object.entries(schemaFor(type))
					.filter(
						([, f]: [string, any]) =>
							f.required && f.type !== 'boolean' && f.type !== 'button_rows'
					)
					.map(([k]) => k),
		})
	);
	const errorKeys = $derived(Object.keys(errors));

	const touched = $state<Record<string, boolean>>({});
	let showAll = $state(false);
	function touch(key: string) {
		touched[key] = true;
	}
	function err(key: string): string {
		const issue = errors[key];
		if (!issue || !(showAll || touched[key])) return '';
		return tr(`cmded.err.${issue.code}`, issue.params);
	}
	const sectionErrors = $derived.by(() => {
		const count: Record<string, number> = { basics: 0, options: 0, actions: 0, reply: 0 };
		for (const k of errorKeys) count[sectionForKey(k)] += 1;
		return count;
	});

	// ---- Unsaved changes -----------------------------------------------------
	let formEl: HTMLFormElement | undefined = $state();
	let baseline = $state('');
	let current = $state('');
	let interacted = false;
	let submitting = $state(false);
	let submitted = false;
	const dirty = $derived(baseline !== '' && current !== baseline);

	function snapshot(): string {
		if (!formEl) return '';
		return JSON.stringify([...new FormData(formEl).entries()].map(([k, v]) => [k, String(v)]));
	}
	async function refresh() {
		await tick();
		current = snapshot();
		// Until the person touches anything, late-arriving defaults are part of the baseline.
		if (!interacted) baseline = current;
	}
	function markInteraction(e: Event) {
		if (!e.isTrusted) return;
		const target = e.target as HTMLElement | null;
		if (e.type === 'click' && target?.closest('.item-toggle, summary, .preview-toggle')) return;
		interacted = true;
		void refresh();
	}
	onMount(() => {
		void refresh();
		const t = setTimeout(refresh, 600);
		const guard = (e: BeforeUnloadEvent) => {
			if (dirty && !submitted) e.preventDefault();
		};
		window.addEventListener('beforeunload', guard);
		// Capture phase: mark the interaction before the field's own handlers update state.
		const form = formEl;
		const events = ['input', 'change', 'click'] as const;
		for (const ev of events) form?.addEventListener(ev, markInteraction, true);
		return () => {
			for (const ev of events) form?.removeEventListener(ev, markInteraction, true);
			clearTimeout(t);
			window.removeEventListener('beforeunload', guard);
		};
	});
	// Anything the editor itself holds in state also triggers a re-read of the form.
	$effect(() => {
		void [
			name,
			description,
			ctxMessage,
			ctxUser,
			requireVoice,
			ephemeral,
			defer,
			responseType,
			responseContent,
			embedTitle,
			embedDescription,
			embedColor,
			permissionPreset,
			customPermission,
			$state.snapshot(options),
			$state.snapshot(actions),
			$state.snapshot(ephemeralConditions),
		];
		void refresh();
	});
	beforeNavigate((nav) => {
		if (dirty && !submitted && nav.type !== 'leave' && !confirm(tr('cmded.leaveConfirm'))) {
			nav.cancel();
		}
	});

	// ---- Submit --------------------------------------------------------------
	let localError = $state('');
	const bannerError = $derived(localError || serverError);

	function firstErrorElement(): HTMLElement | null {
		const key = errorKeys[0];
		if (!key) return null;
		const sec = sectionForKey(key);
		if (key === 'name') return document.getElementById('cmd-name');
		if (key === 'description') return document.getElementById('cmd-description');
		const m = key.match(/^(option|action)\.(\d+)\./);
		if (m) {
			const el = document.getElementById(`${m[1]}-${m[2]}`);
			if (el) {
				el.querySelector<HTMLElement>('.item-body')?.removeAttribute('hidden');
				return el;
			}
		}
		return document.getElementById(`sec-${sec}`);
	}

	function jumpToFirstError() {
		showAll = true;
		// Make sure the offending card is open before we scroll to it.
		const m = errorKeys[0]?.match(/^(option|action)\.(\d+)\./);
		if (m) {
			const list = m[1] === 'option' ? options : actions;
			const item = list[Number(m[2])];
			if (item) item.open = true;
		}
		void tick().then(() => {
			const el = firstErrorElement();
			el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
			el?.querySelector<HTMLElement>('input, select, textarea')?.focus({
				preventScroll: true,
			});
		});
	}

	const submitLabel = $derived(
		permissionsOnly
			? tr('cmded.save.override')
			: mode === 'create'
				? tr('cmded.save.create')
				: tr('cmded.save.save')
	);

	// ---- Delete --------------------------------------------------------------
	let showDelete = $state(false);
	let deleting = $state(false);

	let previewOpen = $state(false);
	const nameShown = $derived(name.trim().toLowerCase());

	const sections = $derived([
		{ id: 'basics', label: tr('cmded.sec.basics') },
		{ id: 'where', label: tr('cmded.sec.where') },
		{ id: 'who', label: tr('cmded.sec.who') },
		{ id: 'options', label: tr('cmded.sec.options') },
		{ id: 'actions', label: tr('cmded.sec.actions') },
		{ id: 'reply', label: tr('cmded.sec.reply') },
	]);
</script>

<svelte:head>
	<title>{mode === 'create' ? tr('cmded.metaCreate') : tr('cmded.metaEdit')}</title>
</svelte:head>

<div class="cmded page app-page">
	<header class="page-head">
		<a class="back" href="/admin/{guildId}/commands">&larr; {tr('cmded.back')}</a>
		<h1>
			{#if mode === 'create'}{tr('cmded.titleCreate')}{:else}{tr('cmded.titleEdit')}
				<span class="title-name">/{command?.name}</span>{/if}
		</h1>
		<p class="sub">{mode === 'create' ? tr('cmded.subCreate') : tr('cmded.subEdit')}</p>
	</header>

	{#if bannerError}
		<div class="notice bad" role="alert">{bannerError}</div>
	{/if}

	{#if isBuiltIn}
		<div class="notice">
			<strong>{tr('cmded.builtin.title')}</strong>
			<br />
			{permissionsOnly
				? tr('cmded.builtin.serverAdmin')
				: canChooseScope
					? tr('cmded.builtin.superAdmin')
					: tr('cmded.builtin.superAdminGlobalOnly')}
		</div>
	{/if}

	{#if isBuiltInCopy}
		<div class="notice">
			<strong>{tr('cmded.copy.title')}</strong>
			<br />
			{tr('cmded.copy.body')}
		</div>
	{/if}

	<div class="layout">
		<form
			bind:this={formEl}
			method="POST"
			action={mode === 'edit' ? '?/update' : undefined}
			novalidate
			class="main"
			class:split={!permissionsOnly}
			use:enhance={({ cancel }) => {
				localError = '';
				if (errorKeys.length > 0) {
					cancel();
					jumpToFirstError();
					return;
				}
				submitting = true;
				return async ({ result, update }) => {
					submitting = false;
					if (result.type === 'redirect') {
						submitted = true;
						await goto(result.location, { invalidateAll: true });
					} else if (result.type === 'failure') {
						localError = String((result.data as any)?.error ?? tr('cmded.saveFailed'));
						window.scrollTo({ top: 0, behavior: 'smooth' });
					} else {
						await update();
					}
				};
			}}
		>
			<input type="hidden" name="guild_id" value={guildId} />
			<input type="hidden" name="is_built_in" value={isBuiltIn ? 'true' : 'false'} />
			{#if canChooseScope}
				<fieldset class="scope">
					<legend>{tr('cmded.scope.legend')}</legend>
					<label class="scope-option">
						<input type="radio" name="scope" value="server" bind:group={scope} />
						<span>
							<strong>{tr('cmded.scope.server')}</strong>
							<small>{tr('cmded.scope.serverHelp')}</small>
						</span>
					</label>
					<label class="scope-option">
						<input type="radio" name="scope" value="global" bind:group={scope} />
						<span>
							<strong>{tr('cmded.scope.global')}</strong>
							<small>{tr('cmded.scope.globalHelp')}</small>
						</span>
					</label>
				</fieldset>
			{/if}
			<input type="hidden" name="default_member_permissions" value={computedPermissions} />

			<!-- Booleans submit as "true" only when on, which is what the server reads. -->
			{#if !permissionsOnly}
				{#if ctxMessage}<input
						type="hidden"
						name="context_menu_message"
						value="true"
					/>{/if}
				{#if ctxUser}<input type="hidden" name="context_menu_user" value="true" />{/if}
				{#if requireVoice}<input type="hidden" name="require_voice" value="true" />{/if}
				{#if ephemeral}<input type="hidden" name="ephemeral" value="true" />{/if}
				{#if defer}<input type="hidden" name="defer" value="true" />{/if}
				<input type="hidden" name="ephemeral_option" value={ephemeralOptionValue} />
				<input type="hidden" name="response_type" value={responseType} />
			{/if}

			{#if permissionsOnly}
				<section class="card sec">
					<div class="sec-body">
						<p class="label">/{command?.name}</p>
						<p class="hint">{command?.description}</p>
					</div>
				</section>
			{/if}

			{#if !permissionsOnly}
				<nav class="chips" aria-label={tr('cmded.jump')}>
					{#each sections as s (s.id)}
						<a href="#sec-{s.id}" class="chip"
							>{s.label}{#if (s.id === 'basics' || s.id === 'options' || s.id === 'actions' || s.id === 'reply') && sectionErrors[s.id] && (showAll || Object.keys(touched).length)}<span
									class="dot"
									aria-hidden="true"
								></span>{/if}</a
						>
					{/each}
				</nav>
			{/if}

			<div class="col">
				{#if !permissionsOnly}
					<!-- 1. Basics -->
					<section class="card sec" id="sec-basics">
						<header class="sec-head">
							<span class="num">1</span>
							<div>
								<h2>{tr('cmded.sec.basics')}</h2>
								<p class="hint">{tr('cmded.basics.help')}</p>
							</div>
						</header>
						<div class="sec-body">
							<div class="field" class:invalid={err('name')}>
								<label for="cmd-name"
									>{tr('cmded.basics.name')} <span class="req">*</span></label
								>
								<div class="slashbox">
									<span aria-hidden="true">/</span>
									<input
										id="cmd-name"
										type="text"
										name="name"
										bind:value={name}
										placeholder={tr('cmded.basics.namePlaceholder')}
										maxlength={NAME_MAX}
										autocomplete="off"
										autocapitalize="off"
										spellcheck="false"
										onblur={() => touch('name')}
									/>
								</div>
								{#if err('name')}<p class="err">{err('name')}</p>
								{:else}<p class="hint">{tr('cmded.basics.nameHint')}</p>{/if}
							</div>

							<div class="field" class:invalid={err('description')}>
								<label for="cmd-description"
									>{tr('cmded.basics.description')}
									<span class="req">*</span></label
								>
								<input
									id="cmd-description"
									type="text"
									name="description"
									bind:value={description}
									maxlength={DESCRIPTION_MAX}
									placeholder={tr('cmded.basics.descriptionPlaceholder')}
									onblur={() => touch('description')}
								/>
								<div class="under">
									{#if err('description')}<p class="err">{err('description')}</p>
									{:else}<p class="hint">
											{tr('cmded.basics.descriptionHint')}
										</p>{/if}
									<span
										class="count"
										class:near={description.length > DESCRIPTION_MAX - 10}
										>{description.length}/{DESCRIPTION_MAX}</span
									>
								</div>
							</div>
						</div>
					</section>

					<!-- 2. Where it appears -->
					<section class="card sec" id="sec-where">
						<header class="sec-head">
							<span class="num">2</span>
							<div>
								<h2>{tr('cmded.sec.where')}</h2>
								<p class="hint">{tr('cmded.where.help')}</p>
							</div>
						</header>
						<div class="sec-body surfaces">
							<div class="surface fixed">
								<span class="s-icon" aria-hidden="true">/</span>
								<div class="s-text">
									<strong>{tr('cmded.where.slash')}</strong>
									<span class="hint">{tr('cmded.where.slashHelp')}</span>
								</div>
								<span class="pill">{tr('cmded.where.always')}</span>
							</div>

							<div class="surface" class:on={ctxMessage}>
								<span class="s-icon" aria-hidden="true">&#128172;</span>
								<div class="s-text">
									<strong>{tr('cmded.where.message')}</strong>
									<span class="hint">{tr('cmded.where.messageHelp')}</span>
									{#if ctxMessage}<span class="hint"
											>{tr('cmded.where.messageVars')}</span
										>{/if}
								</div>
								<Switch
									name=""
									bind:checked={ctxMessage}
									label={tr('cmded.where.message')}
								/>
							</div>

							<div class="surface" class:on={ctxUser}>
								<span class="s-icon" aria-hidden="true">&#128100;</span>
								<div class="s-text">
									<strong>{tr('cmded.where.person')}</strong>
									<span class="hint">{tr('cmded.where.personHelp')}</span>
									{#if ctxUser}<span class="hint"
											>{tr('cmded.where.personVars')}</span
										>{/if}
								</div>
								<Switch
									name=""
									bind:checked={ctxUser}
									label={tr('cmded.where.person')}
								/>
							</div>

							{#if (ctxMessage || ctxUser) && options.length > 0}
								<p class="notice warn">{tr('cmded.where.optionsNote')}</p>
							{/if}
						</div>
					</section>
				{/if}

				<!-- 3. Who can use it -->
				<section class="card sec" id="sec-who">
					<header class="sec-head">
						<span class="num">{permissionsOnly ? 1 : 3}</span>
						<div>
							<h2>{tr('cmded.sec.who')}</h2>
							<p class="hint">{tr('cmded.who.help')}</p>
						</div>
					</header>
					<div class="sec-body">
						<div class="presets" role="radiogroup" aria-label={tr('cmded.who.level')}>
							{#each Object.entries(data.permissionPresets) as [key] (key)}
								<label class="preset" class:on={permissionPreset === key}>
									<input
										type="radio"
										name="permission_preset"
										value={key}
										bind:group={permissionPreset}
									/>
									<span class="p-text">
										<strong>{tr(`cmded.preset.${key}`)}</strong>
										<span class="hint">{tr(`cmded.preset.${key}Help`)}</span>
									</span>
								</label>
							{/each}
						</div>

						{#if permissionPreset === 'custom'}
							<div class="field">
								<span class="label">{tr('cmded.who.customTitle')}</span>
								<p class="hint">{tr('cmded.who.customHelp')}</p>
								<div
									class="perm-grid"
									role="radiogroup"
									aria-label={tr('cmded.who.customTitle')}
								>
									{#each Object.entries(data.permissionFlags) as [key, perm] (key)}
										<label
											class="preset small"
											class:on={customPermission === (perm as any).value}
										>
											<input
												type="radio"
												name="custom_permission"
												value={(perm as any).value}
												bind:group={customPermission}
											/>
											<span class="p-text">
												<strong>{(perm as any).label}</strong>
												<span class="hint">{(perm as any).description}</span
												>
											</span>
										</label>
									{/each}
									{#if customPermission && !knownFlagValues.includes(customPermission)}
										<label class="preset small on">
											<input
												type="radio"
												name="custom_permission"
												value={customPermission}
												bind:group={customPermission}
											/>
											<span class="p-text">
												<strong>{tr('cmded.who.keepCustom')}</strong>
												<span class="hint">{customPermission}</span>
											</span>
										</label>
									{/if}
								</div>
							</div>
						{/if}

						<!-- Role rules are always editable: for a built-in they are saved as this server's override. -->
						<details
							class="more"
							open={!!(
								command?.access_rules?.allow_roles?.length ||
								command?.access_rules?.deny_roles?.length
							)}
						>
							<summary>{tr('cmded.who.roles')}</summary>
							<div class="more-body">
								<CommandAccessRules
									{guildId}
									allow={command?.access_rules?.allow_roles ?? []}
									deny={command?.access_rules?.deny_roles ?? []}
									permissionLevelSet={permissionPreset !== 'everyone'}
								/>
								{#if isBuiltIn && isSuperAdmin}
									<p class="hint">{tr('cmded.who.builtinRolesNote')}</p>
								{/if}
							</div>
						</details>

						{#if !permissionsOnly}
							<div class="switch-row">
								<Switch
									name=""
									bind:checked={requireVoice}
									label={tr('cmded.who.voice')}
									description={tr('cmded.who.voiceHelp')}
								/>
							</div>
						{/if}
					</div>
				</section>
			</div>

			<div class="col">
				{#if !permissionsOnly}
					<!-- 4. Options -->
					<section class="card sec" id="sec-options">
						<header class="sec-head">
							<span class="num">4</span>
							<div>
								<h2>
									{tr('cmded.sec.options')}
									<span class="opt-tag">{tr('cmded.optional')}</span>
								</h2>
								<p class="hint">{tr('cmded.options.help')}</p>
							</div>
						</header>
						<div class="sec-body">
							<CommandOptionsEditor
								bind:options
								types={data.commonOptionTypes}
								{tr}
								{err}
								{touch}
							/>
						</div>
					</section>

					<!-- 5. What it does -->
					<section class="card sec" id="sec-actions">
						<header class="sec-head">
							<span class="num">5</span>
							<div>
								<h2>
									{tr('cmded.sec.actions')}
									<span class="opt-tag">{tr('cmded.optional')}</span>
								</h2>
								<p class="hint">{tr('cmded.actions.help')}</p>
							</div>
						</header>
						<div class="sec-body">
							<CommandActionsEditor
								bind:actions
								{options}
								actionTypes={data.actionTypes}
								webhooks={data.webhooks}
								{channels}
								{roles}
								{templateVariables}
								{guildId}
								{tr}
								{err}
								{touch}
							/>
						</div>
					</section>

					<!-- 6. Reply -->
					<section class="card sec" id="sec-reply">
						<header class="sec-head">
							<span class="num">6</span>
							<div>
								<h2>{tr('cmded.sec.reply')}</h2>
								<p class="hint">{tr('cmded.reply.help')}</p>
							</div>
						</header>
						<div class="sec-body">
							<div
								class="seg-group"
								role="radiogroup"
								aria-label={tr('cmded.reply.type')}
							>
								{#each Object.keys(data.responseTypes) as key (key)}
									<button
										type="button"
										role="radio"
										aria-checked={responseType === key}
										class="seg"
										class:on={responseType === key}
										onclick={() => (responseType = key)}
										>{tr(`cmded.reply.type.${key}`)}</button
									>
								{/each}
							</div>
							<p class="hint">{tr(`cmded.reply.typeHelp.${responseType}`)}</p>

							{#if responseType === 'message'}
								<div class="field" class:invalid={err('reply')}>
									<span class="label">{tr('cmded.reply.message')}</span>
									<DiscordMessageEditor
										name="response_content"
										bind:value={responseContent}
										{channels}
										{roles}
										{templateVariables}
										placeholder={tr('cmded.reply.messagePlaceholder')}
										rows={3}
									/>
									{#if err('reply')}<p class="err">{err('reply')}</p>{/if}
								</div>
							{:else if responseType === 'embed'}
								<div class="field">
									<label for="embed_title">{tr('cmded.reply.embedTitle')}</label>
									<input
										id="embed_title"
										type="text"
										name="embed_title"
										bind:value={embedTitle}
										placeholder={tr('cmded.reply.embedTitlePlaceholder')}
										maxlength="256"
									/>
								</div>
								<div class="field" class:invalid={err('reply')}>
									<label for="embed_description"
										>{tr('cmded.reply.embedDescription')}</label
									>
									<textarea
										id="embed_description"
										name="embed_description"
										rows="3"
										bind:value={embedDescription}
										placeholder={tr('cmded.reply.messagePlaceholder')}
									></textarea>
									{#if err('reply')}<p class="err">{err('reply')}</p>
									{:else}<p class="hint">{tr('cmded.reply.variablesTip')}</p>{/if}
								</div>
								<div class="field">
									<label for="embed_color">{tr('cmded.reply.embedColor')}</label>
									<input
										id="embed_color"
										type="color"
										name="embed_color"
										bind:value={embedColor}
									/>
								</div>
							{/if}

							<div class="switch-row">
								<Switch
									name=""
									bind:checked={ephemeral}
									label={tr('cmded.reply.private')}
									description={tr('cmded.reply.privateHelp')}
								/>
							</div>

							{#if bindableOptions.length > 0}
								<details class="more" open={ephemeralConditions.length > 0}>
									<summary>{tr('cmded.reply.perUse')}</summary>
									<div class="more-body">
										<p class="hint">
											{ephemeralConditions.length
												? tr('cmded.reply.perUseOn')
												: tr('cmded.reply.perUseHelp')}
										</p>
										{#each ephemeralConditions as condition, i (i)}
											{@const bound = bindableOptions.find(
												(b) => b.name === condition.name
											)}
											<div class="cond">
												<div class="cond-head">
													<select
														aria-label={tr('cmded.options.name')}
														value={condition.name}
														onchange={(e) =>
															setConditionOption(
																i,
																e.currentTarget.value
															)}
													>
														{#each bindableOptions as b (b.name)}<option
																value={b.name}>{b.label}</option
															>{/each}
													</select>
													<select
														aria-label={tr('cmded.reply.match')}
														bind:value={condition.negate}
													>
														<option value={false}
															>{tr('cmded.reply.is')}</option
														>
														<option value={true}
															>{tr('cmded.reply.isNot')}</option
														>
													</select>
													<button
														type="button"
														class="btn btn-ghost btn-icon"
														onclick={() =>
															ephemeralConditions.splice(i, 1)}
														aria-label={tr('cmded.remove')}
														>&#10005;</button
													>
												</div>
												{#if bound?.isChoice}
													<div class="cond-values">
														{#each bound.choices as choice (choice.value)}
															<label class="check">
																<input
																	type="checkbox"
																	checked={(
																		condition.values || []
																	).includes(
																		choice.value.toLowerCase()
																	)}
																	onchange={() =>
																		toggleConditionValue(
																			i,
																			choice.value.toLowerCase()
																		)}
																/>
																<span>{choice.label}</span>
															</label>
														{/each}
													</div>
													{#if !(condition.values || []).length}<p
															class="hint warn-text"
														>
															{tr('cmded.reply.pickValue')}
														</p>{/if}
												{:else}
													<p class="hint">
														{condition.negate
															? tr('cmded.reply.privateWhenOff')
															: tr('cmded.reply.privateWhenOn')}
													</p>
												{/if}
											</div>
										{/each}
										<button
											type="button"
											class="btn btn-add"
											onclick={addCondition}
											>+ {tr('cmded.reply.addCondition')}</button
										>
									</div>
								</details>
							{/if}

							<div class="switch-row">
								<Switch
									name=""
									bind:checked={defer}
									label={tr('cmded.reply.defer')}
									description={tr('cmded.reply.deferHelp')}
								/>
							</div>
						</div>
					</section>

					{#if mode === 'edit' && !isBuiltIn}
						<section class="card sec danger-zone" id="sec-danger">
							<div class="sec-body">
								<div class="switch-row">
									<div>
										<strong>{tr('cmded.delete.title')}</strong>
										<p class="hint">{tr('cmded.delete.help')}</p>
									</div>
									<button
										type="button"
										class="btn btn-danger"
										onclick={() => (showDelete = true)}
										>{tr('cmded.delete.button')}</button
									>
								</div>
							</div>
						</section>
					{/if}
				{/if}
			</div>

			<!-- Sticky save bar -->
			<div class="savebar" class:dirty>
				<div class="status" aria-live="polite">
					{#if errorKeys.length > 0 && (showAll || Object.keys(touched).length > 0) && !permissionsOnly}
						<button type="button" class="problems" onclick={jumpToFirstError}>
							{tr('cmded.save.problems', { count: errorKeys.length })}
						</button>
					{:else if dirty}
						<span class="dot-live" aria-hidden="true"></span>{tr('cmded.save.unsaved')}
					{:else if mode === 'create'}
						{tr('cmded.save.newHint')}
					{:else}
						{tr('cmded.save.clean')}
					{/if}
				</div>
				<div class="bar-actions">
					<a class="btn btn-ghost" href="/admin/{guildId}/commands"
						>{tr('cmded.save.cancel')}</a
					>
					<button
						type="submit"
						class="btn btn-primary"
						disabled={submitting || (mode === 'edit' && !dirty)}
					>
						{submitting ? tr('cmded.save.saving') : submitLabel}
					</button>
				</div>
			</div>
		</form>

		{#if !permissionsOnly}
			<aside class="aside">
				<div class="aside-card card">
					<button
						type="button"
						class="preview-toggle"
						aria-expanded={previewOpen}
						onclick={() => (previewOpen = !previewOpen)}
					>
						<strong>{tr('cmded.preview.title')}</strong>
						<span class="hint"
							>{nameShown ? `/${nameShown}` : tr('cmded.preview.toggle')}</span
						>
						<span class="chev" class:open={previewOpen} aria-hidden="true">&#9656;</span
						>
					</button>
					<h3 class="aside-title">{tr('cmded.preview.title')}</h3>
					<div class="preview-body" class:open={previewOpen}>
						<CommandPreview
							{name}
							{description}
							{options}
							contextUser={ctxUser}
							contextMessage={ctxMessage}
							{responseType}
							content={responseContent}
							embed={{
								title: embedTitle,
								description: embedDescription,
								color: embedColor,
							}}
							{ephemeral}
							ephemeralPerUse={ephemeralConditions.length > 0}
							{defer}
							{tr}
						/>
					</div>
				</div>
			</aside>
		{/if}
	</div>

	{#if showDelete}
		<div class="overlay" role="presentation" onclick={() => (showDelete = false)}>
			<div
				class="dialog card"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="del-title"
				tabindex="-1"
				onclick={(e) => e.stopPropagation()}
				onkeydown={(e) => {
					e.stopPropagation();
					if (e.key === 'Escape') showDelete = false;
				}}
			>
				<h3 id="del-title">{tr('cmded.delete.confirmTitle', { name: command?.name })}</h3>
				<p>{tr('cmded.delete.confirmBody')}</p>
				<div class="dialog-actions">
					<button type="button" class="btn" onclick={() => (showDelete = false)}
						>{tr('cmded.save.cancel')}</button
					>
					<form
						method="POST"
						action="?/delete"
						use:enhance={() => {
							deleting = true;
							return async ({ result, update }) => {
								deleting = false;
								if (result.type === 'redirect') {
									submitted = true;
									await goto(result.location, { invalidateAll: true });
								} else {
									showDelete = false;
									if (result.type === 'failure')
										localError = String(
											(result.data as any)?.error ?? tr('cmded.saveFailed')
										);
									else await update();
								}
							};
						}}
					>
						<input type="hidden" name="guild_id" value={guildId} />
						<button type="submit" class="btn btn-danger" disabled={deleting}
							>{deleting
								? tr('cmded.delete.deleting')
								: tr('cmded.delete.confirm')}</button
						>
					</form>
				</div>
			</div>
		</div>
	{/if}
</div>

<style>
	/* One vertical rhythm for everything on the page: header, notices, then the editor.
	   Children do not carry their own outer margins, so a notice can never sit flush against
	   what follows it, and two blocks can never add their margins up into a double gap. */
	.page {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-4);
		align-content: start;
	}
	.back {
		display: inline-block;
		margin-bottom: 0.5rem;
		min-height: 2rem;
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.875rem;
	}
	.back:hover {
		color: var(--color-text);
	}
	h1 {
		margin: 0;
		font-size: clamp(1.35rem, 4vw, 1.85rem);
		overflow-wrap: anywhere;
	}
	.title-name {
		color: var(--color-primary);
	}
	.sub {
		margin: 0.25rem 0 0;
		color: var(--color-text-muted);
	}
	.layout {
		display: grid;
		gap: 1rem;
		grid-template-columns: minmax(0, 1fr);
		align-items: start;
	}
	.main {
		display: grid;
		gap: 1rem;
		min-width: 0;
		grid-template-columns: minmax(0, 1fr);
	}
	.col {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-4);
		align-content: start;
		min-width: 0;
	}
	.col:empty {
		display: none;
	}
	@media (min-width: 1400px) {
		.main.split {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			align-items: start;
		}
		.main.split > :not(.col) {
			grid-column: 1 / -1;
		}
	}
	.main:not(.split) {
		max-width: 60rem;
	}
	.aside {
		order: -1;
		min-width: 0;
	}
	@media (min-width: 1100px) {
		.layout {
			grid-template-columns: minmax(0, 1fr) minmax(22rem, 28rem);
		}
		.aside {
			order: 0;
			position: sticky;
			top: 1rem;
		}
	}
	.aside-card {
		padding: 0.75rem;
	}
	.aside-title {
		display: none;
		margin: 0 0 0.5rem;
		font-size: 0.95rem;
	}
	.preview-toggle {
		width: 100%;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 2.5rem;
		padding: 0;
		background: none;
		border: 0;
		color: inherit;
		font: inherit;
		cursor: pointer;
		text-align: left;
	}
	.preview-toggle .hint {
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.preview-body {
		display: none;
		margin-top: 0.5rem;
	}
	.preview-body.open {
		display: block;
	}
	@media (min-width: 1100px) {
		.preview-toggle {
			display: none;
		}
		.aside-title {
			display: block;
		}
		.preview-body {
			display: block;
			margin-top: 0;
		}
	}

	.chips {
		display: flex;
		gap: 0.5rem;
		overflow-x: auto;
		padding-bottom: 0.25rem;
		scrollbar-width: thin;
	}
	.chip {
		position: relative;
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		min-height: 2.25rem;
		padding: 0 0.75rem;
		border-radius: var(--radius-full);
		border: 1px solid var(--color-border);
		background: var(--color-surface);
		color: var(--color-text-secondary);
		font-size: 0.82rem;
		font-weight: 600;
		text-decoration: none;
	}
	.chip:hover {
		background: var(--color-surface-hover);
	}
	.dot {
		width: 0.5rem;
		height: 0.5rem;
		border-radius: 50%;
		background: var(--color-danger);
	}

	.sec {
		scroll-margin-top: 1rem;
	}
	.sec-head {
		display: flex;
		gap: 0.75rem;
		align-items: flex-start;
		padding: 1rem 1rem 0;
	}
	.sec-head h2 {
		margin: 0;
		font-size: 1.1rem;
	}
	.sec-head .hint {
		margin-top: 0.25rem;
	}
	.num {
		flex: none;
		display: grid;
		place-items: center;
		width: 1.75rem;
		height: 1.75rem;
		border-radius: 50%;
		background: var(--color-primary-soft);
		color: var(--color-primary);
		font-weight: 700;
		font-size: 0.85rem;
	}
	.opt-tag {
		margin-left: 0.5rem;
		font-size: 0.72rem;
		font-weight: 600;
		color: var(--color-text-muted);
	}
	.sec-body {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
		padding: 1rem;
	}
	.slashbox {
		display: flex;
		align-items: center;
		border: 1px solid var(--color-border-strong);
		border-radius: var(--radius-md);
		background: var(--color-background);
	}
	.slashbox:focus-within {
		border-color: var(--color-primary);
		box-shadow: var(--focus-ring);
	}
	.slashbox span {
		padding: 0 0.25rem 0 0.75rem;
		font-weight: 700;
		font-size: 1.1rem;
		color: var(--color-primary);
	}
	.slashbox :global(input) {
		border: 0 !important;
		box-shadow: none !important;
		background: transparent !important;
	}
	.under {
		display: flex;
		gap: 0.75rem;
		justify-content: space-between;
		align-items: flex-start;
	}
	.count {
		flex: none;
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}
	.count.near {
		color: var(--color-warning);
	}

	.surfaces {
		gap: 0.5rem;
	}
	.surface {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
		padding: 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-background);
	}
	.surface.on {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}
	.s-icon {
		flex: none;
		display: grid;
		place-items: center;
		width: 2.25rem;
		height: 2.25rem;
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		font-weight: 700;
	}
	.s-text {
		flex: 1;
		min-width: 0;
		display: grid;
		gap: 0.25rem;
	}
	/* The switch repeats the label for screen readers; sighted users read the card. */
	.surface :global(.switch .text) {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
	}

	.presets,
	.perm-grid {
		display: grid;
		gap: 0.5rem;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr));
	}
	.preset {
		display: flex;
		gap: 0.5rem;
		align-items: flex-start;
		padding: 0.75rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-background);
		cursor: pointer;
	}
	.preset.on {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}
	.preset input {
		margin-top: 0.25rem;
		accent-color: var(--color-primary-button);
	}
	.p-text {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.preset.small {
		padding: 0.5rem 0.75rem;
	}

	.seg-group {
		display: flex;
		flex-wrap: wrap;
		border: 1px solid var(--color-border-strong);
		border-radius: var(--radius-md);
		overflow: hidden;
		width: fit-content;
		max-width: 100%;
	}
	.seg {
		min-height: 2.5rem;
		padding: 0 1rem;
		border: 0;
		background: var(--color-background);
		color: var(--color-text-secondary);
		font: inherit;
		font-weight: 600;
		font-size: 0.875rem;
		cursor: pointer;
	}
	.seg.on {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
	}
	.cond {
		display: grid;
		gap: 0.5rem;
		padding: 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.cond-head {
		display: grid;
		grid-template-columns: 1fr auto auto;
		gap: 0.5rem;
	}
	.cond-values {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 1rem;
	}
	.check {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 2.25rem;
	}
	.warn-text {
		color: var(--color-warning);
	}

	.danger-zone {
		border-color: var(--color-danger);
	}

	/* Save bar sticks to the bottom of the viewport while the form scrolls. */
	.savebar {
		position: sticky;
		bottom: 0;
		z-index: 20;
		display: flex;
		gap: 0.75rem;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		padding: 0.75rem 1rem calc(0.75rem + env(safe-area-inset-bottom));
		margin: 0;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: var(--color-surface);
		box-shadow: 0 -6px 16px hsla(0, 0%, 0%, 0.12);
	}
	.savebar.dirty {
		border-color: var(--color-warning);
	}
	.status {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.875rem;
		color: var(--color-text-secondary);
		min-width: 0;
	}
	.dot-live {
		width: 0.6rem;
		height: 0.6rem;
		border-radius: 50%;
		background: var(--color-warning);
	}
	.problems {
		background: none;
		border: 0;
		padding: 0.25rem 0;
		font: inherit;
		font-weight: 600;
		color: var(--color-danger);
		cursor: pointer;
		text-decoration: underline;
	}
	.bar-actions {
		display: flex;
		gap: 0.5rem;
		margin-left: auto;
	}
	@media (max-width: 520px) {
		.bar-actions {
			width: 100%;
		}
		.bar-actions :global(.btn) {
			flex: 1;
		}
	}

	.overlay {
		position: fixed;
		inset: 0;
		z-index: 1000;
		display: grid;
		place-items: center;
		padding: 1rem;
		background: var(--color-overlay-scrim);
	}
	.dialog {
		max-width: 26rem;
		width: 100%;
		padding: 1.25rem;
	}
	.dialog h3 {
		margin: 0 0 0.5rem;
	}
	.dialog-actions {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
		margin-top: 1rem;
	}
</style>
