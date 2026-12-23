<script lang="ts">
	import { getTranslator } from '$lib/i18n.js';
	const { data } = $props();
	const tr = getTranslator();
	const when = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
</script>

<svelte:head>
	<title>{tr('verify.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="verify">
	<h1>{tr('verify.title')}</h1>
	<p class="hash"><code>{data.hash}</code></p>
	{#if data.found}
		<section class="ok" role="status">
			<h2>{tr('verify.found')}</h2>
			<dl>
				<dt>{tr('verify.document')}</dt>
				<dd>{data.found.releaseName}</dd>
				<dt>{tr('verify.server')}</dt>
				<dd>{data.found.serverName}</dd>
				<dt>{tr('verify.signedAt')}</dt>
				<dd>{when(data.found.signedAt)}</dd>
				<dt>{tr('verify.version')}</dt>
				<dd>{data.found.version}</dd>
				<dt>{tr('verify.status')}</dt>
				<dd>
					{data.found.status}{data.found.revokedAt
						? `, ${when(data.found.revokedAt)}`
						: ''}
				</dd>
			</dl>
			{#if data.found.others > 0}<p>{tr('verify.others', { n: data.found.others })}</p>{/if}
			<p class="note">{tr('verify.note')}</p>
		</section>
	{:else}
		<section class="none" role="status">
			<h2>{tr('verify.notFound')}</h2>
			<p>{tr('verify.notFoundHelp')}</p>
		</section>
	{/if}
	<p><a href="/verify">{tr('verify.another')}</a></p>
</main>

<style>
	.verify {
		max-width: 40rem;
		margin: 3rem auto;
		padding: 0 var(--space-4);
		display: grid;
		gap: var(--space-3);
	}
	.hash code {
		word-break: break-all;
	}
	section {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: var(--space-4);
	}
	.ok {
		border-color: var(--color-success, #2e7d32);
	}
	dl {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: var(--space-1) var(--space-4);
	}
	dt {
		font-weight: 600;
	}
	dd {
		margin: 0;
	}
	.note {
		opacity: 0.75;
		font-size: 0.9rem;
	}
</style>
