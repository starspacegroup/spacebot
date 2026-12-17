<script lang="ts">
	import { getTranslator } from '$lib/i18n.js';
	const { form } = $props();
	const tr = getTranslator();
</script>

<svelte:head>
	<title>{tr('verify.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="verify">
	<h1>{tr('verify.title')}</h1>
	<p>{tr('verify.intro')}</p>
	<form method="POST">
		<label for="hash">{tr('verify.hash')}</label>
		<input
			id="hash"
			name="hash"
			value={form?.hash ?? ''}
			placeholder="64 hex characters"
			autocomplete="off"
			spellcheck="false"
			required
		/>
		{#if form?.error}<p class="err" role="alert">{tr('verify.badHash')}</p>{/if}
		<button class="btn btn-primary" type="submit">{tr('verify.check')}</button>
	</form>
</main>

<style>
	.verify {
		max-width: 40rem;
		margin: 3rem auto;
		padding: 0 var(--space-4);
		display: grid;
		gap: var(--space-3);
	}
	input {
		width: 100%;
		font-family: var(--font-mono, monospace);
	}
	.err {
		color: var(--color-danger, #c0392b);
	}
</style>
