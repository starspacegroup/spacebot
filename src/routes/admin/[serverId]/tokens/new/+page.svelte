<script lang="ts">
	import TokenEditor from '$lib/components/tokens/TokenEditor.svelte';
	import { getTranslator } from '$lib/i18n.js';

	const { data, form } = $props();
	const tr = getTranslator();
</script>

<svelte:head>
	<title>{tr('tokens.new')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page">
	<a class="back" href="/admin/{data.serverId}/tokens">← {tr('tokens.title')}</a>
	<h1>{tr('tokens.new')}</h1>
	{#if form?.message}<div class="banner" role="alert">{form.message}</div>{/if}
	<TokenEditor guildId={data.serverId} {form} />
</div>

<style>
	.page {
		max-width: 56rem;
		margin: 0 auto;
		padding: 1.5rem 1rem 4rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
	}
	h1 {
		margin: 0;
	}
	.banner {
		border: 1px solid var(--color-danger);
		background: var(--color-danger-soft);
		border-radius: var(--radius-md);
		padding: 0.6rem 0.9rem;
	}
</style>
