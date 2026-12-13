<script lang="ts">
	import type { Snippet } from 'svelte';

	/** A titled group of related controls, with an optional explanation. */
	const {
		title,
		hint = '',
		children,
	}: { title: string; hint?: string; children: Snippet } = $props();
</script>

<fieldset class="ui-fieldset">
	<legend>{title}</legend>
	{#if hint}<p class="hint">{hint}</p>{/if}
	{@render children()}
</fieldset>

<style>
	.ui-fieldset {
		min-width: 0;
		margin: 0;
		padding: 0.75rem 1rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	legend {
		padding: 0 0.25rem;
		font-size: 0.9rem;
		font-weight: 600;
		color: var(--color-text);
	}
	.hint {
		margin: 0 0 0.75rem;
		font-size: 0.8rem;
		line-height: 1.45;
		color: var(--color-text-muted);
	}
</style>
