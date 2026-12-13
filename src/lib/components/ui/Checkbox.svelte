<script lang="ts">
	/**
	 * A compact checkbox for long lists (roles, permissions, verbs). Use Switch
	 * for a single on/off setting. The label wraps instead of spilling into the
	 * next column, so long names like READ_MESSAGE_HISTORY stay inside the box.
	 */
	let {
		name,
		label,
		value = undefined,
		checked = $bindable(false),
		disabled = false,
		onchange,
	}: {
		name: string;
		label: string;
		value?: string;
		checked?: boolean;
		disabled?: boolean;
		onchange?: (event: Event) => void;
	} = $props();
</script>

<label class="ui-check" class:disabled>
	<input type="checkbox" {name} {value} {disabled} bind:checked {onchange} />
	<span>{label}</span>
</label>

<style>
	.ui-check {
		display: flex;
		align-items: flex-start;
		gap: 0.5rem;
		min-width: 0;
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius-md);
		font-size: 0.85rem;
		line-height: 1.35;
		color: var(--color-text);
		cursor: pointer;
	}
	.ui-check:hover:not(.disabled) {
		background: var(--color-surface-elevated);
	}
	.ui-check.disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}
	input {
		flex: none;
		margin: 0.125rem 0 0;
		accent-color: var(--color-primary-button);
	}
	input:focus-visible {
		outline: none;
		box-shadow: var(--focus-ring);
	}
	span {
		min-width: 0;
		overflow-wrap: anywhere;
	}
</style>
