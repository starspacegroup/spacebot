<script lang="ts">
	import type { Snippet } from 'svelte';

	const {
		variant = 'primary',
		size = 'md',
		label = 'Button',
		type = 'button',
		disabled = false,
		onclick,
		children,
	}: {
		variant?: 'primary' | 'secondary' | 'danger';
		size?: 'sm' | 'md';
		/** Button text when no child content is supplied. */
		label?: string;
		type?: 'button' | 'submit' | 'reset';
		disabled?: boolean;
		onclick?: (event: MouseEvent) => void;
		children?: Snippet;
	} = $props();
</script>

<button class="ui-button {variant} {size}" {type} {disabled} {onclick}>
	{#if children}{@render children()}{:else}{label}{/if}
</button>

<style>
	.ui-button {
		border: 1px solid transparent;
		border-radius: var(--radius-md);
		padding: 0.5rem 1rem;
		font: inherit;
		font-weight: 700;
		cursor: pointer;
	}
	.sm {
		padding: 0.25rem 0.75rem;
		font-size: 0.82rem;
	}
	.ui-button:focus-visible {
		outline: none;
		box-shadow: var(--focus-ring);
	}
	.ui-button:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
	.primary {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
	}
	.secondary {
		background: var(--color-surface);
		color: var(--color-text);
		border-color: var(--color-border);
	}
	.danger {
		background: var(--color-danger);
		color: white;
	}
</style>
