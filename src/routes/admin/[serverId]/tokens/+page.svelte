<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data } = $props();
	const tr = getTranslator();
	const atLimit = $derived(data.tokens.length >= data.limits.tokens);
	const off = $derived(data.commands.filter((c) => !c.enabled));
</script>

<svelte:head>
	<title>{tr('tokens.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page">
	<header class="head">
		<div>
			<h1>🪙 {tr('tokens.title')}</h1>
			<p class="sub">{tr('tokens.intro')}</p>
		</div>
		{#if !atLimit}
			<a class="primary" href="/admin/{data.serverId}/tokens/new">+ {tr('tokens.new')}</a>
		{:else}
			<span class="hint">{tr('tokens.atLimit', { n: data.limits.tokens })}</span>
		{/if}
	</header>

	{#if data.tokens.length === 0}
		<section class="empty">
			<h2>{tr('tokens.emptyTitle')}</h2>
			<p>{tr('tokens.emptyBody')}</p>
			<a class="primary" href="/admin/{data.serverId}/tokens/new">{tr('tokens.emptyCta')}</a>
		</section>
	{:else}
		<ul class="list">
			{#each data.tokens as t (t.id)}
				<li class="token" class:off={!t.enabled}>
					<div class="top">
						<a class="name" href="/admin/{data.serverId}/tokens/{t.id}">
							<span class="emoji">{t.emoji || '🪙'}</span>
							<span>
								<strong>{t.name}</strong>
								{#if t.description}<small>{t.description}</small>{/if}
							</span>
						</a>
						<form
							method="POST"
							action="?/toggle"
							use:enhance={() =>
								async ({ result }) => {
									if (result.type === 'success')
										toast.success(String(result.data?.message ?? ''));
									else
										toast.error(
											String(
												(result as any).data?.message ??
													tr('tokens.saveFailed')
											)
										);
									await invalidateAll();
								}}
						>
							<input type="hidden" name="id" value={t.id} />
							<input type="hidden" name="enabled" value={!t.enabled} />
							<button
								type="submit"
								class="pill"
								class:on={t.enabled}
								role="switch"
								aria-checked={t.enabled}
							>
								{t.enabled ? tr('tokens.on') : tr('tokens.off')}
							</button>
						</form>
					</div>

					<ul class="rules">
						{#each t.rules as r}<li>{r}</li>{:else}<li class="muted">
								{tr('tokens.noRules')}
							</li>{/each}
					</ul>

					<div class="foot">
						<span>{tr('tokens.holders', { n: t.holders })}</span>
						<span>{tr('tokens.inCirculation', { n: t.total })}</span>
						{#if t.announces}<span>🔔 {tr('tokens.announcing')}</span>{/if}
						<a href="/admin/{data.serverId}/tokens/{t.id}">{tr('tokens.manage')} →</a>
					</div>
				</li>
			{/each}
		</ul>
	{/if}

	<section class="commands">
		<h2>{tr('tokens.commandsTitle')}</h2>
		<p class="sub">{tr('tokens.commandsBody')}</p>
		<ul>
			{#each data.commands as c (c.name)}
				<li>
					<code>/{c.name}</code>
					<span>{tr(`tokens.cmd.${c.name}`)}</span>
					<span class="state" class:on={c.enabled}
						>{c.enabled ? tr('tokens.on') : tr('tokens.off')}</span
					>
				</li>
			{/each}
		</ul>
		{#if off.length}
			<a class="link" href="/admin/{data.serverId}/commands"
				>{tr('tokens.turnOnCommands')} →</a
			>
		{/if}
	</section>
</div>

<style>
	.page {
		max-width: 56rem;
		margin: 0 auto;
		padding: 1.5rem 1rem 4rem;
		display: flex;
		flex-direction: column;
		gap: 1.2rem;
	}
	.head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
		flex-wrap: wrap;
	}
	h1 {
		margin: 0;
	}
	h2 {
		margin: 0;
		font-size: 1.05rem;
	}
	.sub,
	.hint,
	.muted {
		margin: 0.3rem 0 0;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.page a.primary,
	.page a.primary:visited {
		color: white;
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.6rem 1.1rem;
		border-radius: var(--radius-md);
		font-weight: 600;
		text-decoration: none;
	}
	.empty,
	.commands,
	.token {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1.1rem;
	}
	.empty {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		align-items: flex-start;
	}
	.empty p {
		margin: 0;
		max-width: 44rem;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.9rem;
	}
	.token {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
	}
	.token.off {
		opacity: 0.7;
	}
	.top {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		align-items: center;
	}
	.name {
		display: flex;
		gap: 0.8rem;
		align-items: center;
		text-decoration: none;
		color: inherit;
		min-width: 0;
	}
	.name small {
		display: block;
		color: var(--color-text-muted);
	}
	.emoji {
		font-size: 1.8rem;
	}
	.pill {
		border: 1px solid var(--color-border);
		background: transparent;
		color: var(--color-text-muted);
		border-radius: 999px;
		padding: 0.3rem 0.9rem;
		cursor: pointer;
		font-weight: 600;
	}
	.pill.on {
		color: var(--color-success);
		border-color: var(--color-success);
	}
	.rules {
		margin: 0;
		padding-left: 1.1rem;
		display: grid;
		gap: 0.25rem;
		font-size: 0.9rem;
	}
	.foot {
		display: flex;
		gap: 1.1rem;
		flex-wrap: wrap;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}
	.foot a {
		margin-left: auto;
	}
	.commands ul {
		list-style: none;
		margin: 0.6rem 0;
		padding: 0;
		display: grid;
		gap: 0.4rem;
	}
	.commands li {
		display: flex;
		gap: 0.8rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.commands li span:nth-of-type(1) {
		color: var(--color-text-muted);
		flex: 1;
	}
	.state {
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}
	.state.on {
		color: var(--color-success);
	}
</style>
