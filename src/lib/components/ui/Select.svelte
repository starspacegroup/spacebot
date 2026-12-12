<script lang="ts">
	import type { Snippet } from 'svelte';

	/** A labelled <select>. Pass the <option>s as children. */
	let {
		label,
		name,
		value = $bindable(''),
		hint = '',
		disabled = false,
		children,
	}: {
		label: string;
		name: string;
		value?: string | number;
		hint?: string;
		disabled?: boolean;
		children: Snippet;
	} = $props();
</script>

<label class="ui-select">
	<span class="label">{label}</span>
	<select {name} {disabled} bind:value>
		{@render children()}
	</select>
	{#if hint}<small>{hint}</small>{/if}
</label>

<style>
	.ui-select {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
		color: var(--color-text);
	}
	.label {
		font-size: 0.85rem;
		font-weight: 600;
	}
	select {
		width: 100%;
		min-width: 0;
		box-sizing: border-box;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		color: var(--color-text);
		padding: 0.55rem 0.7rem;
		font: inherit;
		font-size: 0.9rem;
		text-overflow: ellipsis;
	}
	select:focus-visible {
		outline: none;
		box-shadow: var(--focus-ring);
	}
	select:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}
	small {
		color: var(--color-text-muted);
		font-size: 0.78rem;
		line-height: 1.4;
	}
</style>
