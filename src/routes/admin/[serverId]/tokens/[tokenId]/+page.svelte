<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import TokenEditor from '$lib/components/tokens/TokenEditor.svelte';
	import UserSelector from '$lib/components/UserSelector.svelte';
	import Switch from '$lib/components/Switch.svelte';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data, form } = $props();
	const tr = getTranslator();
	const t = $derived(data.token);

	let adjustUser = $state('');
	let adjustMode = $state('give');
	let announce = $state(true);
	let confirmReset = $state('');
	let confirmDelete = $state('');

	const result =
		(okText?: string) =>
		async ({ result: r, update }: any) => {
			if (r.type === 'success') toast.success(r.data?.message ?? okText ?? '');
			else if (r.type === 'failure') toast.error(r.data?.message ?? tr('tokens.saveFailed'));
			if (r.type !== 'redirect') {
				await update({ reset: false });
				await invalidateAll();
			} else await update();
		};
	const when = (s: string) => new Date(s.replace(' ', 'T') + 'Z').toLocaleString();
</script>

<svelte:head>
	<title>{t.name} · {tr('tokens.title')}</title>
</svelte:head>

<div class="page app-page">
	<a class="back" href="/admin/{data.serverId}/tokens">← {tr('tokens.title')}</a>
	<header class="head">
		<h1><span>{t.emoji || '🪙'}</span> {t.name}</h1>
		<p class="sub">
			{tr('tokens.holders', { n: data.stats.holders })} · {tr('tokens.inCirculation', {
				n: data.stats.total,
			})}
		</p>
	</header>
	{#if page.url.searchParams.get('created')}
		<div class="note">{tr('tokens.createdNote')}</div>
	{/if}

	<TokenEditor guildId={data.serverId} token={t} {form} />

	<div class="card-grid">
		<section class="card" id="members">
			<h2>{tr('tokens.sec.members')}</h2>
			<p class="hint">{tr('tokens.sec.membersHint')}</p>
			<form method="POST" action="?/adjust" use:enhance={() => result()} class="adjust">
				<div class="field">
					<label for="adj-user">{tr('tokens.adjust.member')}</label>
					<UserSelector
						guildId={data.serverId}
						name="user"
						bind:value={adjustUser}
						multiple={false}
						showAnyOption={false}
					/>
				</div>
				<div class="field">
					<label for="adj-mode">{tr('tokens.adjust.action')}</label>
					<select id="adj-mode" name="mode" bind:value={adjustMode}>
						<option value="give">{tr('tokens.adjust.give')}</option>
						<option value="take">{tr('tokens.adjust.take')}</option>
						<option value="set">{tr('tokens.adjust.set')}</option>
					</select>
				</div>
				<div class="field">
					<label for="adj-amount">{tr('tokens.adjust.amount')}</label>
					<input
						id="adj-amount"
						name="amount"
						type="number"
						min={adjustMode === 'set' ? 0 : 1}
						required
					/>
				</div>
				<div class="field wide">
					<label for="adj-note">{tr('tokens.adjust.note')}</label>
					<input
						id="adj-note"
						name="note"
						maxlength="200"
						placeholder={tr('tokens.adjust.notePh')}
					/>
				</div>
				<Switch
					name="announce"
					bind:checked={announce}
					label={tr('tokens.adjust.announce')}
				/>
				<button type="submit" class="primary" disabled={!adjustUser}
					>{tr('tokens.adjust.go')}</button
				>
			</form>

			<h3>{tr('tokens.top')}</h3>
			{#if data.board.length === 0}
				<p class="muted">{tr('tokens.nobody')}</p>
			{:else}
				<ol class="board">
					{#each data.board as r, i (r.userId)}
						<li>
							<span class="rank">{i + 1}</span>
							<span class="who">{r.name}</span>
							<strong>{r.balance.toLocaleString()}</strong>
							<small>{tr('tokens.earnedTotal', { n: r.lifetime })}</small>
						</li>
					{/each}
				</ol>
			{/if}
		</section>

		<section class="card" id="history">
			<h2>{tr('tokens.sec.history')}</h2>
			{#if data.ledger.length === 0}
				<p class="muted">{tr('tokens.noHistory')}</p>
			{:else}
				<ul class="ledger">
					{#each data.ledger as l (l.id)}
						<li>
							<span class="delta" class:neg={l.delta < 0}
								>{l.delta > 0 ? '+' : ''}{l.delta}</span
							>
							<span class="who">{l.name}</span>
							<span class="why">
								{tr(`tokens.source.${l.source}`)}{#if l.actorName}
									· {l.actorName}{/if}{#if l.note}
									· “{l.note}”{/if}
							</span>
							<small>{when(l.createdAt)}</small>
						</li>
					{/each}
				</ul>
			{/if}
		</section>

		<section class="card danger" id="danger">
			<h2>{tr('tokens.sec.danger')}</h2>
			<form method="POST" action="?/reset" use:enhance={() => result()} class="confirm">
				<div class="field">
					<label for="c-reset">{tr('tokens.resetLabel')}</label>
					<small>{tr('tokens.resetHint')}</small>
					<input
						id="c-reset"
						name="confirm"
						bind:value={confirmReset}
						placeholder={t.name}
						autocomplete="off"
					/>
				</div>
				<button type="submit" class="warn" disabled={confirmReset.trim() !== t.name}
					>{tr('tokens.reset')}</button
				>
			</form>
			<form method="POST" action="?/delete" use:enhance={() => result()} class="confirm">
				<div class="field">
					<label for="c-del">{tr('tokens.deleteLabel')}</label>
					<small>{tr('tokens.deleteHint')}</small>
					<input
						id="c-del"
						name="confirm"
						bind:value={confirmDelete}
						placeholder={t.name}
						autocomplete="off"
					/>
				</div>
				<button type="submit" class="warn" disabled={confirmDelete.trim() !== t.name}
					>{tr('tokens.delete')}</button
				>
			</form>
		</section>
	</div>
</div>

<style>
	/* Form controls: the same look as the automation editor's. */
	.page :global(input:not([type='hidden']):not([type='checkbox'])),
	.page :global(select),
	.page :global(textarea) {
		width: 100%;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text);
		font-size: 1rem;
		font-family: inherit;
		min-width: 0;
		box-sizing: border-box;
	}
	.page :global(textarea) {
		resize: vertical;
		min-height: 4.5rem;
	}
	.page :global(input:focus-visible),
	.page :global(select:focus-visible),
	.page :global(textarea:focus-visible) {
		outline: 2px solid var(--color-primary);
		outline-offset: 1px;
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
	}
	h1 {
		margin: 0;
	}
	h2 {
		margin: 0;
		font-size: 1.1rem;
	}
	h3 {
		margin: 0.5rem 0 0;
		font-size: 0.95rem;
	}
	.sub,
	.hint,
	.muted {
		margin: 0;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.note {
		border: 1px solid var(--color-success);
		border-radius: var(--radius-md);
		padding: 0.5rem 1rem;
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.card.danger {
		border-color: var(--color-danger);
	}
	.adjust {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: 0.75rem;
		align-items: end;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.field.wide {
		grid-column: 1 / -1;
	}
	label {
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-text-secondary);
	}
	small {
		color: var(--color-text-muted);
	}
	.primary {
		background: var(--color-primary);
		color: white;
		border: none;
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
	}
	.primary:disabled,
	.warn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.warn {
		background: transparent;
		color: var(--color-danger);
		border: 1px solid var(--color-danger);
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
		align-self: flex-start;
	}
	.confirm {
		display: flex;
		gap: 1rem;
		align-items: flex-end;
		flex-wrap: wrap;
	}
	.confirm .field {
		flex: 1;
		min-width: 14rem;
	}
	.board,
	.ledger {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.25rem;
	}
	.board li,
	.ledger li {
		display: flex;
		gap: 0.75rem;
		align-items: baseline;
		flex-wrap: wrap;
		padding: 0.25rem 0;
		border-bottom: 1px solid var(--color-border);
	}
	.rank {
		width: 1.5rem;
		color: var(--color-text-muted);
	}
	.who {
		flex: 1;
		min-width: 8rem;
		overflow-wrap: anywhere;
	}
	.delta {
		min-width: 3.5rem;
		font-weight: 700;
		color: var(--color-success);
	}
	.delta.neg {
		color: var(--color-danger);
	}
	.why {
		flex: 2;
		min-width: 10rem;
		color: var(--color-text-muted);
		font-size: 0.88rem;
	}

	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.card-grid {
		--card-min: 30rem;
	}
	.card-grid > .card {
		min-width: 0;
	}
</style>
