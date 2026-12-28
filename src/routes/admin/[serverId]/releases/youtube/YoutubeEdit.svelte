<script lang="ts">
	/** Edit a published video on YouTube (title, description, tags, category, privacy, schedule). */
	import { enhance } from '$app/forms';
	import { getTranslator } from '$lib/i18n.js';

	type Row = {
		id: number;
		title: string;
		description: string;
		tags: string[];
		categoryId: string;
		privacy: string;
		publishAt: string | null;
	};
	const {
		row,
		categories,
		submit,
	}: {
		row: Row;
		categories: ReadonlyArray<{ id: string; name: string }>;
		submit: () => any;
	} = $props();

	const tr = getTranslator();
	// svelte-ignore state_referenced_locally
	let privacy = $state(row.privacy);
	function toLocal(iso: string | null): string {
		if (!iso) return '';
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return '';
		const pad = (n: number) => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}
	// svelte-ignore state_referenced_locally
	let local = $state(toLocal(row.publishAt));
	const iso = $derived.by(() => {
		if (privacy !== 'private' || !local) return '';
		const d = new Date(local);
		return Number.isNaN(d.getTime()) ? '' : d.toISOString();
	});
	const zone =
		typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';
</script>

<form class="edit" method="POST" action="?/editUpload" use:enhance={submit}>
	<input type="hidden" name="id" value={row.id} />
	<label class="field" for="e{row.id}-title">
		<span>{tr('youtube.h.title')}</span>
		<input id="e{row.id}-title" name="title" value={row.title} maxlength="100" required />
	</label>
	<label class="field" for="e{row.id}-desc">
		<span>{tr('youtube.h.description')}</span>
		<textarea id="e{row.id}-desc" name="description" rows="5" maxlength="5000"
			>{row.description}</textarea
		>
	</label>
	<label class="field" for="e{row.id}-tags">
		<span>{tr('youtube.f.tags')}</span>
		<input id="e{row.id}-tags" name="tags" value={row.tags.join(', ')} />
	</label>
	<div class="row">
		<label class="field" for="e{row.id}-cat">
			<span>{tr('youtube.f.category')}</span>
			<select id="e{row.id}-cat" name="categoryId">
				{#each categories as c (c.id)}
					<option value={c.id} selected={c.id === row.categoryId}>{c.name}</option>
				{/each}
			</select>
		</label>
		<label class="field" for="e{row.id}-privacy">
			<span>{tr('youtube.f.privacy')}</span>
			<select id="e{row.id}-privacy" name="privacy" bind:value={privacy}>
				<option value="private">{tr('youtube.privacy.private')}</option>
				<option value="unlisted">{tr('youtube.privacy.unlisted')}</option>
				<option value="public">{tr('youtube.privacy.public')}</option>
			</select>
		</label>
	</div>
	<div class="field">
		<label for="e{row.id}-at">{tr('youtube.f.publishAt')}</label>
		<input
			id="e{row.id}-at"
			type="datetime-local"
			bind:value={local}
			disabled={privacy !== 'private'}
		/>
		<input type="hidden" name="publishAt" value={iso} />
		<small>
			{#if iso}{tr('youtube.f.publishAtShown', {
					local: new Date(iso).toLocaleString(),
					zone,
					utc: iso,
				})}{:else}{tr('youtube.f.publishAtHelp')}{/if}
		</small>
	</div>
	<button class="primary" type="submit">{tr('youtube.h.saveEdit')}</button>
</form>

<style>
	.edit {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		max-width: 48rem;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: 0.75rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}
	input:not([type='hidden']),
	select,
	textarea {
		width: 100%;
		box-sizing: border-box;
		min-width: 0;
	}
	textarea {
		font: inherit;
		resize: vertical;
	}
	small {
		color: var(--color-text-muted);
		font-size: 0.85rem;
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.5rem 1rem;
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
		align-self: flex-start;
	}
</style>
