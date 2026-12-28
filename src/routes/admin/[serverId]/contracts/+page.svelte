<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data } = $props();
	const tr = getTranslator();
	const STATUSES = ['draft', 'sent', 'completed', 'declined', 'voided', 'expired'] as const;
	const atLimit = $derived(data.total >= data.limits.contracts);
	const when = (s: number | null) => (s ? new Date(s * 1000).toLocaleDateString() : '');
	const href = (over: Record<string, string | number>) => {
		const p = new URLSearchParams();
		const next: Record<string, string | number> = { status: data.status, q: data.q, ...over };
		for (const [k, v] of Object.entries(next)) if (v !== '' && v !== 0) p.set(k, String(v));
		const s = p.toString();
		return `/admin/${data.serverId}/contracts${s ? `?${s}` : ''}`;
	};

	const done =
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') toast.success(String(d.message ?? ''));
			else toast.error(String(d.message ?? tr('contracts.failed')));
			await invalidateAll();
		};
</script>

<svelte:head>
	<title>{tr('contracts.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<header class="head">
		<div>
			<h1>✍️ {tr('contracts.title')}</h1>
			<p class="sub">{tr('contracts.intro')}</p>
		</div>
		<form method="POST" action="?/create" use:enhance={done} class="new">
			{#if data.templates.length}
				<select name="templateId" aria-label={tr('contracts.fromTemplate')}>
					<option value="">{tr('contracts.blank')}</option>
					{#each data.templates as t (t.id)}<option value={t.id}>{t.name}</option>{/each}
				</select>
			{/if}
			<button class="primary" type="submit" disabled={atLimit}>{tr('contracts.new')}</button>
		</form>
	</header>

	{#if atLimit}<p class="notice">{tr('contracts.atLimit', { n: data.limits.contracts })}</p>{/if}

	<nav class="tabs" aria-label={tr('contracts.filter')}>
		<a href={href({ status: '', page: 0 })} class:on={!data.status}>
			{tr('contracts.all')} <span>{data.total}</span>
		</a>
		{#each STATUSES as st (st)}
			<a href={href({ status: st, page: 0 })} class:on={data.status === st}>
				{tr(`contracts.status.${st}`)} <span>{data.counts[st] ?? 0}</span>
			</a>
		{/each}
	</nav>

	<form class="search" method="GET" role="search">
		{#if data.status}<input type="hidden" name="status" value={data.status} />{/if}
		<input
			name="q"
			value={data.q}
			placeholder={tr('contracts.search')}
			aria-label={tr('contracts.search')}
			maxlength="80"
		/>
		<button class="ghost" type="submit">{tr('contracts.searchGo')}</button>
	</form>

	{#if data.contracts.length === 0}
		<section class="card empty">
			<p>{data.q || data.status ? tr('contracts.noMatch') : tr('contracts.empty')}</p>
		</section>
	{:else}
		<ul class="list card-grid">
			{#each data.contracts as c (c.id)}
				<li>
					<a class="item" href="/admin/{data.serverId}/contracts/{c.id}">
						<span class="grow">
							<strong>{c.title}</strong>
							<span class="meta">
								{c.signedCount} / {c.signerCount}
								{tr('contracts.signedCount')}
								{#if c.status === 'sent' && c.expiresAt}
									· {tr('contracts.expires')} {when(c.expiresAt)}
								{:else if c.sentAt}
									· {tr('contracts.sentOn')} {when(c.sentAt)}
								{:else}
									· {tr('contracts.createdOn')} {when(c.createdAt)}
								{/if}
							</span>
						</span>
						<span class="badge s-{c.status}">{tr(`contracts.status.${c.status}`)}</span>
					</a>
				</li>
			{/each}
		</ul>
		<div class="pager">
			{#if data.page > 1}<a href={href({ page: data.page - 1 })}>← {tr('contracts.newer')}</a
				>{/if}
			{#if data.hasMore}<a href={href({ page: data.page + 1 })}>{tr('contracts.older')} →</a
				>{/if}
		</div>
	{/if}

	{#if data.templates.length}
		<section class="card">
			<h2>{tr('contracts.templates')}</h2>
			<p class="muted">{tr('contracts.templatesHelp')}</p>
			<div class="card-grid">
				{#each data.templates as t (t.id)}
					<div class="item static">
						<span class="grow">
							<strong>{t.name}</strong>
							<span class="meta"
								>{t.signers}
								{tr('contracts.signers')} · {t.fields}
								{tr('contracts.fields')}</span
							>
						</span>
						<form method="POST" action="?/deleteTemplate" use:enhance={done}>
							<input type="hidden" name="templateId" value={t.id} />
							<button class="danger" type="submit">{tr('contracts.delete')}</button>
						</form>
					</div>
				{/each}
			</div>
		</section>
	{/if}
</div>

<style>
	.head {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		flex-wrap: wrap;
		align-items: flex-start;
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.sub,
	.muted,
	.meta {
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.sub {
		margin: 0.25rem 0 0;
	}
	.new {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.notice {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.tabs {
		display: flex;
		gap: 0.25rem;
		flex-wrap: wrap;
		border-bottom: 1px solid var(--color-border);
	}
	.tabs a {
		padding: 0.5rem 0.75rem;
		text-decoration: none;
		color: var(--color-text-muted);
		border-bottom: 2px solid transparent;
	}
	.tabs a.on {
		color: var(--color-text);
		border-bottom-color: var(--color-primary);
		font-weight: 600;
	}
	.tabs span {
		font-size: 0.8rem;
		opacity: 0.7;
		margin-left: var(--space-1);
	}
	.search {
		display: flex;
		gap: 0.5rem;
	}
	.search input {
		flex: 1;
		max-width: 30rem;
		min-width: 0;
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.empty {
		align-items: center;
		text-align: center;
		color: var(--color-text-muted);
	}
	.item {
		display: flex;
		gap: 1rem;
		align-items: center;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		color: inherit;
		background: var(--color-surface);
	}
	a.item:hover {
		border-color: var(--color-primary);
	}
	.grow {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
	}
	.badge {
		font-size: 0.8rem;
		padding: var(--space-1) var(--space-3);
		border-radius: var(--radius-full);
		border: 1px solid var(--color-border);
		white-space: nowrap;
	}
	.s-sent {
		border-color: var(--color-primary);
		color: var(--color-primary);
	}
	.s-completed {
		border-color: var(--color-success, #2e7d32);
		color: var(--color-success, #2e7d32);
	}
	.s-declined,
	.s-voided,
	.s-expired {
		border-color: var(--color-error, #d33);
		color: var(--color-error, #d33);
	}
	.pager {
		display: flex;
		justify-content: space-between;
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.5rem 1rem;
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
	}
	.primary:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.ghost {
		background: transparent;
		border: 1px solid var(--color-border);
		color: inherit;
		padding: var(--space-2) var(--space-4);
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	.danger {
		background: transparent;
		color: var(--color-error, #d33);
		border: 1px solid currentColor;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}

	.sub {
		max-width: 70ch;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.list li,
	.list a.item {
		min-width: 0;
		height: 100%;
		box-sizing: border-box;
	}
</style>
