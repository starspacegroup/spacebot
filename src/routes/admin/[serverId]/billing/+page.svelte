<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data } = $props();
	const tr = getTranslator();

	const done =
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') toast.success(String(d.message ?? ''));
			else toast.error(String(d.message ?? tr('usebill.saveFailed')));
			await invalidateAll();
		};

	const limitRows = $derived([
		{
			key: 'max_commands',
			label: tr('usebill.limit.commands'),
			used: data.counts.commandsActive,
		},
		{
			key: 'max_automations',
			label: tr('usebill.limit.automations'),
			used: data.counts.automationsActive,
		},
		{
			key: 'max_api_keys',
			label: tr('usebill.limit.apiKeys'),
			used: data.counts.apiKeysActive,
		},
		{ key: 'max_webhooks', label: tr('usebill.limit.webhooks'), used: data.counts.webhooks },
		{ key: 'max_inbound_webhooks', label: tr('usebill.limit.inbound'), used: null },
		{ key: 'stats_retention_days', label: tr('usebill.limit.statsDays'), used: null },
	]);
	const show = (v: number | null | undefined) => (v === null || v === undefined ? '∞' : v);
	const kindLabel = (kind: string) => {
		const key = `usebill.kind.${kind}`;
		const t = tr(key);
		return t === key ? kind : t;
	};
</script>

<svelte:head>
	<title>{tr('usebill.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<header class="head">
		<h1>🧾 {tr('usebill.title')}</h1>
		<p class="sub">{tr('usebill.intro')}</p>
	</header>

	<p class="notice">{tr('usebill.notLive')}</p>

	{#if data.loadError}
		<p class="notice error">{tr('usebill.loadError')}</p>
	{/if}

	{#if data.legacySubscription}
		<p class="notice">{tr('usebill.legacySubscription')}</p>
	{/if}

	<div class="card-columns">
		<section class="card">
			<h2>{tr('usebill.thisMonth')}</h2>
			<p class="sub">{tr('usebill.thisMonthHelp')}</p>
			{#each data.usage as u (u.kind + u.unit)}
				<div class="row">
					<span>
						{kindLabel(u.kind)}: {u.quantity}
						{u.unit}
						{#if !u.gated}<span class="muted">({tr('usebill.recordedOnly')})</span>{/if}
					</span>
					<strong>{u.owed}</strong>
				</div>
			{:else}
				<p class="muted">{tr('usebill.nothingUsed')}</p>
			{/each}
			<p class="hint">
				{data.account.enabled ? tr('usebill.switchOn') : tr('usebill.switchOff')}
				· {tr('usebill.spent')}: {data.account.spent} · {tr('usebill.cap')}: {data.account
					.cap}
				{#if data.account.capReached}· {tr('usebill.capReached')}{/if}
			</p>
			<form class="inline" method="POST" action="?/usageCap" use:enhance={done}>
				<label class="field">
					<span>{tr('usebill.capLabel')}</span>
					<input
						type="number"
						name="capDollars"
						min="0"
						max="1000"
						step="0.01"
						value={data.account.capDollars}
					/>
				</label>
				<button class="primary" type="submit">{tr('usebill.save')}</button>
			</form>
			{#if data.isSuperAdmin}
				<form method="POST" action="?/usageAccess" use:enhance={done}>
					<Switch
						name="enabled"
						checked={data.account.enabled}
						label={tr('usebill.switchLabel')}
						description={tr('usebill.switchHelp')}
						onchange={(_checked, e) => e.currentTarget.form?.requestSubmit()}
					/>
				</form>
			{/if}
		</section>

		<section class="card">
			<h2>{tr('usebill.free')}</h2>
			<p class="sub">{tr('usebill.freeBody')}</p>
		</section>

		<section class="card">
			<h2>{tr('usebill.limits')}</h2>
			<p class="sub">{tr('usebill.limitsHelp')}</p>
			{#each limitRows as r (r.key)}
				<div class="row">
					<span>{r.label}</span>
					<span>
						{#if r.used !== null}{r.used} /
						{/if}{show((data.limits as any)[r.key])}
						{#if data.limits.overridden.includes(r.key)}
							<span class="muted">({tr('usebill.overridden')})</span>
						{/if}
					</span>
				</div>
			{/each}
		</section>
	</div>
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4, 1rem);
	}
	.head h1 {
		margin: 0 0 var(--space-1, 0.25rem);
		color: var(--color-text);
	}
	.sub,
	.muted,
	.hint {
		color: var(--color-text-muted);
		margin: 0;
	}
	.notice {
		padding: var(--space-3, 0.75rem) var(--space-4, 1rem);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md, 8px);
		background: var(--color-background-alt);
		margin: 0;
	}
	.notice.error {
		border-color: var(--color-danger);
	}
	.card {
		background: var(--color-background-alt);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md, 8px);
		padding: var(--space-4, 1rem);
		display: flex;
		flex-direction: column;
		gap: var(--space-3, 0.75rem);
	}
	.card h2 {
		margin: 0;
		font-size: 1.1rem;
	}
	.row {
		display: flex;
		justify-content: space-between;
		gap: var(--space-3, 0.75rem);
		padding: var(--space-2, 0.5rem) 0;
		border-bottom: 1px solid var(--color-border);
	}
	.inline {
		display: flex;
		align-items: flex-end;
		gap: var(--space-3, 0.75rem);
		flex-wrap: wrap;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1, 0.25rem);
	}
	.primary {
		padding: var(--space-2, 0.5rem) var(--space-4, 1rem);
		border-radius: var(--radius-md, 8px);
		border: none;
		background: var(--color-primary);
		color: white;
		cursor: pointer;
	}
</style>
