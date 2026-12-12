<script lang="ts">
	/**
	 * A labelled text or number input. Pair with Select and Checkbox so every
	 * form in the admin looks and wraps the same way.
	 */
	let {
		label,
		name,
		value = $bindable(''),
		hint = '',
		placeholder = '',
		type = 'text',
		min,
		max,
		required = false,
		disabled = false,
	}: {
		label: string;
		name: string;
		value?: string | number;
		hint?: string;
		placeholder?: string;
		type?: 'text' | 'number' | 'url' | 'email';
		min?: number;
		max?: number;
		required?: boolean;
		disabled?: boolean;
	} = $props();
</script>

<label class="ui-field">
	<span class="label">{label}</span>
	<input {name} {type} {min} {max} {placeholder} {required} {disabled} bind:value />
	{#if hint}<small>{hint}</small>{/if}
</label>

<style>
	.ui-field {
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
	input {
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
	}
	input:focus-visible {
		outline: none;
		box-shadow: var(--focus-ring);
	}
	input:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}
	small {
		color: var(--color-text-muted);
		font-size: 0.78rem;
		line-height: 1.4;
	}
</style>
