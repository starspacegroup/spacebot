<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';

	const { data, form } = $props();
	const tr = getTranslator();
	let busy = $state(false);
	const justSigned = $derived(form?.success === true);
</script>

<svelte:head>
	<title>{data.problem ? tr('sign.title') : data.name} · {tr('sign.title')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="page">
	{#if data.problem}
		<h1>{tr('sign.title')}</h1>
		<p>{tr(`sign.problem.${data.problem}`)}</p>
	{:else}
		<h1>{data.name}</h1>
		<p class="sub">{tr('sign.for', { server: data.guildName, name: data.displayName })}</p>

		{#if justSigned}
			<p class="ok" role="status">
				{form?.message}
				<a href={data.recordUrl}>{tr('sign.yourCopy')}</a>
			</p>
		{:else if data.signed}
			<p class="ok" role="status">
				{tr('sign.already')}
				<a href={data.recordUrl}>{tr('sign.yourCopy')}</a>
			</p>
		{:else if data.blocked}
			<p class="warn" role="alert">{data.blocked}</p>
		{/if}

		{#if data.counterparty || data.governingLaw}
			<dl class="terms">
				{#if data.counterparty}<dt>{tr('sign.between')}</dt>
					<dd>{data.counterparty}</dd>{/if}
				{#if data.governingLaw}<dt>{tr('sign.law')}</dt>
					<dd>{data.governingLaw}</dd>{/if}
			</dl>
		{/if}
		<article class="text" tabindex="0" aria-label={tr('sign.textLabel')}>{data.text}</article>
		{#if data.recordingNotice}<p class="notice">🔴 {data.recordingNotice}</p>{/if}

		{#if !justSigned && !data.signed && !data.blocked}
			<form
				method="POST"
				action="?/sign"
				use:enhance={() => {
					busy = true;
					return async ({ update }) => {
						await update();
						busy = false;
						await invalidateAll();
					};
				}}
			>
				<input type="hidden" name="versionId" value={data.versionId} />
				{#if data.method === 'clauses'}
					<fieldset>
						<legend>{tr('sign.clauses')}</legend>
						{#each data.clauses as c, i}
							<label class="check"
								><input type="checkbox" name="tick" value={i} required /><span
									>{c}</span
								></label
							>
						{/each}
					</fieldset>
				{/if}
				{#each data.fields as f (f.key)}
					<label class="field">
						<span>{f.label}{f.required ? ' *' : ''}</span>
						{#if f.multiline}<textarea name="f_{f.key}" rows="3" required={f.required}
							></textarea>
						{:else}<input name="f_{f.key}" required={f.required} />{/if}
					</label>
				{/each}
				{#if data.method === 'typed_name'}
					<label class="field">
						<span>{tr('sign.typeName')}</span>
						<input
							name="name"
							autocomplete="name"
							minlength="2"
							maxlength="100"
							required
						/>
					</label>
				{/if}
				<label class="check econsent"
					><input type="checkbox" name="econsent" required /><span
						>{data.econsentText}</span
					></label
				>
				{#if data.captureNetwork}<p class="sub">{tr('sign.networkNotice')}</p>{/if}
				{#if form && !form.success}<p class="warn" role="alert">{form.message}</p>{/if}
				<button class="primary" type="submit" disabled={busy} aria-busy={busy}>
					{busy ? tr('sign.signing') : tr('sign.button')}
				</button>
			</form>
		{/if}
	{/if}
</main>

<style>
	.terms {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 0.25rem 1rem;
		margin: 0;
	}
	.terms dt {
		opacity: 0.7;
	}
	.terms dd {
		margin: 0;
	}
	.econsent {
		align-items: flex-start;
	}
	@media (max-width: 40rem) {
		.text {
			max-height: none;
		}
		.primary {
			align-self: stretch;
		}
	}
	.page {
		max-width: 44rem;
		margin: 0 auto;
		padding: 2rem 1rem 4rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	h1 {
		margin: 0;
	}
	.sub {
		margin: 0;
		color: var(--color-text-muted);
	}
	.text {
		white-space: pre-wrap;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		max-height: 28rem;
		overflow: auto;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.check {
		display: flex;
		gap: 0.5rem;
		align-items: flex-start;
	}
	fieldset {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.ok,
	.warn,
	.notice {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.ok {
		border-color: var(--color-success);
	}
	.warn {
		border-color: var(--color-error, #d33);
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.75rem 1.5rem;
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
		align-self: flex-start;
	}
	.primary:disabled {
		opacity: 0.6;
	}
</style>
