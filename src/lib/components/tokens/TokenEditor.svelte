<script lang="ts">
	/**
	 * Create or edit a token: its name and look, what earns it (rules), and who hears about it
	 * (announcements). One form. The rules go to the server as one JSON field; the same checks the
	 * server runs (engine.ts) run here too, so a problem shows beside the field before Save.
	 */
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import ChannelSelector from '$lib/components/ChannelSelector.svelte';
	import RoleSelector from '$lib/components/RoleSelector.svelte';
	import Switch from '$lib/components/Switch.svelte';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';
	import { describeRule } from '$lib/tokens/describe.js';
	import {
		DEFAULT_ANNOUNCE_TEXT,
		LIMITS,
		checkRule,
		checkToken,
		renderAnnouncement,
	} from '$lib/tokens/engine.js';

	const { guildId, token: tokenProp = null, form = null } = $props();
	// The form starts from the saved token once; after that the fields are the person's own.
	const token = untrack(() => tokenProp);
	const tr = getTranslator();

	type RuleForm = {
		id?: number;
		kind: 'message' | 'voice';
		enabled: boolean;
		amount: number | string;
		every: number | string;
		cooldownSeconds: number | string;
		dailyCap: number | string;
		minLength: number | string;
		skipAlone: boolean;
		skipMuted: boolean;
		channelMode: 'all' | 'only' | 'except';
		channels: string;
		roles: string;
	};

	const toForm = (r: any): RuleForm => ({
		id: r.id,
		kind: r.kind,
		enabled: r.enabled,
		amount: r.amount,
		every: r.every,
		cooldownSeconds: r.cooldownSeconds,
		dailyCap: r.dailyCap ?? '',
		minLength: r.minLength,
		skipAlone: r.skipAlone,
		skipMuted: r.skipMuted,
		channelMode: r.channelMode,
		channels: (r.channelIds ?? []).join(','),
		roles: (r.excludedRoleIds ?? []).join(','),
	});

	const blank = (kind: 'message' | 'voice'): RuleForm => ({
		kind,
		enabled: true,
		amount: 1,
		every: kind === 'message' ? 10 : 10,
		cooldownSeconds: kind === 'message' ? 30 : 0,
		dailyCap: '',
		minLength: 0,
		skipAlone: true,
		skipMuted: true,
		channelMode: 'all',
		channels: '',
		roles: '',
	});

	// Fields start from the saved token (or the form the server sent back after a failed save).
	let name = $state(token?.name ?? '');
	let plural = $state(token?.plural ?? '');
	let emoji = $state(token?.emoji ?? '');
	let description = $state(token?.description ?? '');
	let enabled = $state(token?.enabled ?? true);
	let maxBalance = $state<number | string>(token?.maxBalance ?? '');
	let announceMode = $state<'off' | 'every' | 'milestones'>(token?.announceMode ?? 'off');
	let announceChannelId = $state(token?.announceChannelId ?? '');
	let dmMember = $state(token?.dmMember ?? false);
	let milestonesText = $state((token?.milestones ?? [100, 500, 1000]).join(', '));
	let announceText = $state(token?.announceText || DEFAULT_ANNOUNCE_TEXT);
	const rules = $state<RuleForm[]>(token ? token.rules.map(toForm) : [blank('message')]);
	let saving = $state(false);
	let showErrors = $state(false);

	const csv = (s: string) => (s ? s.split(',').filter((x) => x.trim()) : []);
	const num = (v: number | string) => (v === '' || v === null ? null : Number(v));

	const ruleInputs = $derived(
		rules.map((r) => ({
			id: r.id,
			kind: r.kind,
			enabled: r.enabled,
			amount: num(r.amount),
			every: num(r.every),
			cooldownSeconds: num(r.cooldownSeconds) ?? 0,
			dailyCap: num(r.dailyCap),
			minLength: num(r.minLength) ?? 0,
			skipAlone: r.skipAlone,
			skipMuted: r.skipMuted,
			channelMode: r.channelMode,
			channelIds: csv(r.channels),
			excludedRoleIds: csv(r.roles),
		}))
	);

	const milestones = $derived(
		milestonesText
			.split(/[\s,]+/)
			.filter(Boolean)
			.map(Number)
	);

	const tokenCheck = $derived(
		checkToken({
			name,
			plural,
			emoji,
			description,
			enabled,
			maxBalance: num(maxBalance),
			announceMode,
			announceChannelId: announceChannelId || null,
			milestones: milestones.some((n) => !Number.isFinite(n)) ? [NaN] : milestones,
			announceText,
			dmMember,
		})
	);
	const ruleChecks = $derived(ruleInputs.map((r) => checkRule(r)));
	const tokenErrors = $derived(tokenCheck.ok ? [] : tokenCheck.errors);
	const ruleErrorsAt = (i: number) => {
		const c = ruleChecks[i];
		return c && !c.ok ? c.errors : [];
	};
	const blocked = $derived(!tokenCheck.ok || ruleChecks.some((c) => !c.ok));
	const bad = (field: string) => showErrors && tokenErrors.includes(field);
	const badRule = (i: number, field: string) => showErrors && ruleErrorsAt(i).includes(field);
	// What the server said was wrong after a failed save.
	const serverBad = (field: string) => (form?.errors ?? []).includes(field);

	const look = $derived({
		name: name || tr('tokens.sampleName'),
		plural: plural || name || tr('tokens.sampleName'),
		emoji,
	});

	const summary = (r: RuleForm, i: number) => {
		const c = ruleChecks[i];
		return c && c.ok ? describeRule({ ...c.value, id: 0 }, look) : tr('tokens.ruleIncomplete');
	};

	const sampleAnnouncement = $derived(
		renderAnnouncement(announceText || DEFAULT_ANNOUNCE_TEXT, {
			userId: '123456789012345678',
			userName: 'Sam',
			token: look,
			amount: 5,
			balance: 105,
			milestone: 100,
			reason: 'message',
		}).replace(/<@\d+>/g, '@Sam')
	);

	const presets = [
		{
			key: 'chat',
			rule: () => ({
				...blank('message'),
				amount: 1,
				every: 5,
				cooldownSeconds: 30,
				minLength: 10,
				dailyCap: 50,
			}),
		},
		{
			key: 'voice',
			rule: () => ({ ...blank('voice'), amount: 1, every: 10, dailyCap: 100 }),
		},
	];

	function addRule(r: RuleForm) {
		if (rules.length >= LIMITS.rulesPerToken) return;
		rules.push(r);
	}

	function submit({ cancel }: { cancel: () => void }) {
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
		saving = true;
		return async ({ result, update }: any) => {
			saving = false;
			if (result.type === 'success') {
				toast.success(result.data?.message ?? tr('tokens.saved'));
				await invalidateAll();
			} else if (result.type === 'redirect') {
				await goto(result.location);
			} else {
				toast.error(result.data?.message ?? tr('tokens.saveFailed'));
				await update({ reset: false });
			}
		};
	}

	const mode = $derived(token ? 'edit' : 'new');
</script>

<form method="POST" action="?/save" use:enhance={submit} class="editor">
	<input type="hidden" name="rules" value={JSON.stringify(ruleInputs)} />

	<!-- 1. The token -->
	<section class="card sec-token">
		<h2>{tr('tokens.sec.token')}</h2>
		<p class="hint">{tr('tokens.sec.tokenHint')}</p>

		<div class="grid">
			<div class="field" data-invalid={bad('name') || serverBad('name')}>
				<label for="t-name">{tr('tokens.name')}</label>
				<input
					id="t-name"
					name="name"
					bind:value={name}
					maxlength={LIMITS.name}
					placeholder={tr('tokens.namePh')}
				/>
				{#if bad('name') || serverBad('name')}<p class="error">
						{tr('tokens.err.name')}
					</p>{/if}
			</div>
			<div class="field" data-invalid={bad('plural')}>
				<label for="t-plural">{tr('tokens.plural')}</label>
				<input
					id="t-plural"
					name="plural"
					bind:value={plural}
					maxlength={LIMITS.name}
					placeholder={tr('tokens.pluralPh')}
				/>
				<small>{tr('tokens.pluralHint')}</small>
			</div>
			<div class="field" data-invalid={bad('emoji')}>
				<label for="t-emoji">{tr('tokens.emoji')}</label>
				<input
					id="t-emoji"
					name="emoji"
					bind:value={emoji}
					maxlength={LIMITS.emoji}
					placeholder="⭐"
				/>
				<small>{tr('tokens.emojiHint')}</small>
			</div>
			<div class="field" data-invalid={bad('maxBalance')}>
				<label for="t-max">{tr('tokens.max')}</label>
				<input
					id="t-max"
					name="maxBalance"
					type="number"
					min="1"
					bind:value={maxBalance}
					placeholder={tr('tokens.maxPh')}
				/>
				<small>{tr('tokens.maxHint')}</small>
				{#if bad('maxBalance')}<p class="error">{tr('tokens.err.maxBalance')}</p>{/if}
			</div>
		</div>

		<div class="field" data-invalid={bad('description')}>
			<label for="t-desc">{tr('tokens.description')}</label>
			<input
				id="t-desc"
				name="description"
				bind:value={description}
				maxlength={LIMITS.description}
				placeholder={tr('tokens.descriptionPh')}
			/>
		</div>

		<Switch
			name="enabled"
			bind:checked={enabled}
			label={tr('tokens.enabled')}
			description={tr('tokens.enabledHint')}
		/>
	</section>

	<!-- 2. What earns it -->
	<section class="card sec-rules">
		<h2>{tr('tokens.sec.rules')}</h2>
		<p class="hint">{tr('tokens.sec.rulesHint')}</p>

		{#if rules.length === 0}
			<p class="empty">{tr('tokens.noRules')}</p>
		{/if}

		{#each rules as r, i (i)}
			<div
				class="rule"
				class:off={!r.enabled}
				data-invalid={showErrors && ruleErrorsAt(i).length > 0}
			>
				<header>
					<div class="rule-title">
						<span class="kind">{r.kind === 'message' ? '💬' : '🎤'}</span>
						<strong
							>{r.kind === 'message'
								? tr('tokens.kind.message')
								: tr('tokens.kind.voice')}</strong
						>
					</div>
					<div class="rule-actions">
						<Switch
							name="rule_on_{i}"
							bind:checked={r.enabled}
							label={r.enabled ? tr('tokens.ruleOn') : tr('tokens.rulePaused')}
						/>
						<button
							type="button"
							class="link danger"
							onclick={() => rules.splice(i, 1)}
							aria-label={tr('tokens.removeRule')}
						>
							{tr('tokens.removeRule')}
						</button>
					</div>
				</header>

				<p class="summary">{summary(r, i)}</p>

				<div class="grid">
					<div class="field" data-invalid={badRule(i, 'amount')}>
						<label for="r{i}-amount">{tr('tokens.rule.amount')}</label>
						<input
							id="r{i}-amount"
							type="number"
							min="1"
							max={LIMITS.amount}
							bind:value={r.amount}
						/>
					</div>
					<div class="field" data-invalid={badRule(i, 'every')}>
						<label for="r{i}-every"
							>{r.kind === 'message'
								? tr('tokens.rule.everyMessages')
								: tr('tokens.rule.everyMinutes')}</label
						>
						<input
							id="r{i}-every"
							type="number"
							min="1"
							max={r.kind === 'voice' ? LIMITS.everyMinutes : LIMITS.everyMessage}
							bind:value={r.every}
						/>
					</div>
					<div class="field" data-invalid={badRule(i, 'dailyCap')}>
						<label for="r{i}-cap">{tr('tokens.rule.dailyCap')}</label>
						<input
							id="r{i}-cap"
							type="number"
							min="1"
							placeholder={tr('tokens.rule.noLimit')}
							bind:value={r.dailyCap}
						/>
						<small>{tr('tokens.rule.dailyCapHint')}</small>
					</div>
					{#if r.kind === 'message'}
						<div class="field" data-invalid={badRule(i, 'cooldownSeconds')}>
							<label for="r{i}-cool">{tr('tokens.rule.cooldown')}</label>
							<input
								id="r{i}-cool"
								type="number"
								min="0"
								bind:value={r.cooldownSeconds}
							/>
							<small>{tr('tokens.rule.cooldownHint')}</small>
						</div>
						<div class="field" data-invalid={badRule(i, 'minLength')}>
							<label for="r{i}-min">{tr('tokens.rule.minLength')}</label>
							<input id="r{i}-min" type="number" min="0" bind:value={r.minLength} />
							<small>{tr('tokens.rule.minLengthHint')}</small>
						</div>
					{/if}
				</div>

				{#if r.kind === 'voice'}
					<div class="checks">
						<Switch
							name="rule_alone_{i}"
							bind:checked={r.skipAlone}
							label={tr('tokens.rule.skipAlone')}
							description={tr('tokens.rule.skipAloneHint')}
						/>
						<Switch
							name="rule_muted_{i}"
							bind:checked={r.skipMuted}
							label={tr('tokens.rule.skipMuted')}
							description={tr('tokens.rule.skipMutedHint')}
						/>
					</div>
				{/if}

				<div class="grid">
					<div class="field" data-invalid={badRule(i, 'channelIds')}>
						<label for="r{i}-mode">{tr('tokens.rule.where')}</label>
						<select id="r{i}-mode" bind:value={r.channelMode}>
							<option value="all">{tr('tokens.rule.whereAll')}</option>
							<option value="only">{tr('tokens.rule.whereOnly')}</option>
							<option value="except">{tr('tokens.rule.whereExcept')}</option>
						</select>
						{#if r.channelMode !== 'all'}
							<ChannelSelector
								{guildId}
								name="rule_ch_{i}"
								bind:value={r.channels}
								multiple={true}
								typeFilter={r.kind === 'voice' ? 'voice' : 'text'}
								placeholder={tr('tokens.rule.pickChannels')}
							/>
						{/if}
					</div>
					{#if r.kind === 'message'}
						<div class="field">
							<label for="r{i}-roles">{tr('tokens.rule.excludeRoles')}</label>
							<RoleSelector
								{guildId}
								name="rule_roles_{i}"
								bind:value={r.roles}
								multiple={true}
								placeholder={tr('tokens.rule.pickRoles')}
							/>
							<small>{tr('tokens.rule.excludeRolesHint')}</small>
						</div>
					{/if}
				</div>
			</div>
		{/each}

		<div class="add-row">
			<button
				type="button"
				class="ghost"
				disabled={rules.length >= LIMITS.rulesPerToken}
				onclick={() => addRule(blank('message'))}
			>
				💬 {tr('tokens.addMessage')}
			</button>
			<button
				type="button"
				class="ghost"
				disabled={rules.length >= LIMITS.rulesPerToken}
				onclick={() => addRule(blank('voice'))}
			>
				🎤 {tr('tokens.addVoice')}
			</button>
			{#if mode === 'new'}
				{#each presets as p (p.key)}
					<button
						type="button"
						class="chip"
						disabled={rules.length >= LIMITS.rulesPerToken}
						onclick={() => addRule(p.rule())}
					>
						{tr(`tokens.preset.${p.key}`)}
					</button>
				{/each}
			{/if}
		</div>
		{#if showErrors && (tokenErrors.includes('rules') || rules.length > LIMITS.rulesPerToken)}
			<p class="error">{tr('tokens.err.tooMany')}</p>
		{/if}
		<p class="hint">{tr('tokens.rulesNote')}</p>
	</section>

	<!-- 3. Who hears about it -->
	<section class="card sec-announce">
		<h2>{tr('tokens.sec.announce')}</h2>
		<p class="hint">{tr('tokens.sec.announceHint')}</p>

		<div class="grid">
			<div class="field" data-invalid={bad('announceMode')}>
				<label for="a-mode">{tr('tokens.announce.mode')}</label>
				<select id="a-mode" name="announceMode" bind:value={announceMode}>
					<option value="off">{tr('tokens.announce.off')}</option>
					<option value="milestones">{tr('tokens.announce.milestones')}</option>
					<option value="every">{tr('tokens.announce.every')}</option>
				</select>
				{#if announceMode === 'every'}<small>{tr('tokens.announce.everyHint')}</small>{/if}
			</div>

			{#if announceMode !== 'off'}
				<div class="field" data-invalid={bad('announceChannelId')}>
					<label for="a-channel">{tr('tokens.announce.channel')}</label>
					<ChannelSelector
						{guildId}
						name="announceChannelId"
						bind:value={announceChannelId}
						typeFilter="text"
						placeholder={tr('tokens.announce.pickChannel')}
					/>
					{#if bad('announceChannelId')}<p class="error">
							{tr('tokens.err.announceChannelId')}
						</p>{/if}
				</div>
			{/if}
		</div>

		{#if announceMode !== 'off'}
			<Switch
				name="dmMember"
				bind:checked={dmMember}
				label={tr('tokens.announce.dm')}
				description={tr('tokens.announce.dmHint')}
			/>

			{#if announceMode === 'milestones'}
				<div class="field" data-invalid={bad('milestones')}>
					<label for="a-ms">{tr('tokens.announce.milestoneList')}</label>
					<input
						id="a-ms"
						name="milestones"
						bind:value={milestonesText}
						placeholder="100, 500, 1000"
					/>
					<small>{tr('tokens.announce.milestoneHint')}</small>
					{#if bad('milestones')}<p class="error">{tr('tokens.err.milestones')}</p>{/if}
				</div>
			{:else}
				<input type="hidden" name="milestones" value={milestonesText} />
			{/if}

			<div class="field" data-invalid={bad('announceText')}>
				<label for="a-text">{tr('tokens.announce.text')}</label>
				<textarea
					id="a-text"
					name="announceText"
					rows="3"
					maxlength={LIMITS.announceText}
					bind:value={announceText}></textarea>
				<small>{tr('tokens.announce.vars')}</small>
			</div>
			<div class="preview" aria-live="polite">
				<span class="preview-label">{tr('tokens.announce.preview')}</span>
				<p>{sampleAnnouncement}</p>
			</div>
		{:else}
			<input type="hidden" name="milestones" value={milestonesText} />
			<input type="hidden" name="announceText" value={announceText} />
		{/if}
	</section>

	<div class="bar">
		{#if showErrors && blocked}<span class="error">{tr('tokens.fixFirst')}</span>{/if}
		<button type="submit" class="primary" disabled={saving}>
			{saving
				? tr('tokens.saving')
				: mode === 'new'
					? tr('tokens.create')
					: tr('tokens.save')}
		</button>
	</div>
</form>

<style>
	/* Form controls: the same look as the automation editor's. */
	.editor :global(input:not([type='hidden']):not([type='checkbox'])),
	.editor :global(select),
	.editor :global(textarea) {
		width: 100%;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text);
		font-size: 1rem;
		font-family: inherit;
		min-width: 0;
		box-sizing: border-box;
	}
	.editor :global(textarea) {
		resize: vertical;
		min-height: 4.5rem;
	}
	.editor :global(input:focus-visible),
	.editor :global(select:focus-visible),
	.editor :global(textarea:focus-visible) {
		outline: 2px solid var(--color-primary);
		outline-offset: 1px;
	}
	.editor {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
		min-width: 0;
	}
	h2 {
		margin: 0;
		font-size: 1.1rem;
	}
	.hint {
		margin: 0;
		color: var(--color-text-muted);
		font-size: 0.88rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
		gap: 1rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}
	label {
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-text-secondary);
	}
	small {
		color: var(--color-text-muted);
		font-size: 0.78rem;
	}
	.error {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-danger);
	}
	.field[data-invalid='true'] input,
	.field[data-invalid='true'] textarea,
	.field[data-invalid='true'] select {
		border-color: var(--color-danger);
	}
	.rule {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.rule.off {
		opacity: 0.65;
	}
	.rule[data-invalid='true'] {
		border-color: var(--color-danger);
	}
	.rule header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
	}
	.rule-title {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.rule-actions {
		display: flex;
		gap: 1rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.summary {
		margin: 0;
		padding: 0.5rem 0.75rem;
		border-radius: var(--radius-md);
		background: var(--color-primary-soft);
		font-size: 0.9rem;
	}
	.checks {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
		gap: 0.5rem;
	}
	.add-row {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}
	.ghost,
	.chip {
		border: 1px dashed var(--color-border);
		background: transparent;
		color: var(--color-text);
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	.chip {
		border-style: solid;
		font-size: 0.82rem;
		color: var(--color-text-muted);
	}
	.ghost:disabled,
	.chip:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.link {
		background: none;
		border: none;
		cursor: pointer;
		font: inherit;
		font-size: 0.85rem;
		text-decoration: underline;
	}
	.link.danger {
		color: var(--color-danger);
	}
	.empty {
		margin: 0;
		color: var(--color-text-muted);
	}
	.preview {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem 1rem;
		background: var(--color-surface-elevated);
	}
	.preview p {
		margin: 0.25rem 0 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.preview-label {
		font-size: 0.72rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-text-muted);
	}
	.bar {
		display: flex;
		justify-content: flex-end;
		align-items: center;
		gap: 1rem;
		position: sticky;
		bottom: 0;
		padding: 0.75rem 0;
		background: linear-gradient(transparent, var(--color-background, transparent) 40%);
	}
	.primary {
		background: var(--color-primary);
		color: white;
		border: none;
		padding: 0.75rem 1.5rem;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
	}
	.primary:disabled {
		opacity: 0.6;
		cursor: wait;
	}
	@media (min-width: 1200px) {
		.editor {
			display: grid;
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			grid-template-rows: auto 1fr auto;
			align-items: start;
		}
		.sec-token {
			grid-area: 1 / 1;
		}
		.sec-announce {
			grid-area: 2 / 1;
		}
		.sec-rules {
			grid-area: 1 / 2 / span 2;
		}
		.bar {
			grid-area: 3 / 1 / auto / -1;
		}
	}
</style>
