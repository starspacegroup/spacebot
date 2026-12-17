<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';

	const { data, form } = $props();
	const tr = getTranslator();
	let busy = $state(false);
	let declining = $state(false);
	const signedNow = $derived(form?.success === true && !form?.declined);
	const declinedNow = $derived(form?.declined === true);
	const when = (s: number | null) => (s ? new Date(s * 1000).toLocaleString() : '');
	const submit = () => {
		busy = true;
		return async ({ update }: any) => {
			await update({ reset: false });
			busy = false;
			await invalidateAll();
		};
	};
</script>

<svelte:head>
	<title>{data.title ?? tr('contracts.sign.title')} · {tr('contracts.sign.title')}</title>
	<meta name="robots" content="noindex, nofollow" />
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<main class="page">
	{#if data.problem}
		<h1>{data.title ?? tr('contracts.sign.title')}</h1>
		<p role="alert">{tr(`contracts.sign.problem.${data.problem}`)}</p>
		{#if data.problem === 'login' && data.loginUrl}
			<a class="primary" href={data.loginUrl}>{tr('contracts.sign.login')}</a>
		{/if}
	{:else}
		<h1>{data.title}</h1>
		<p class="sub">{tr('contracts.sign.for', { name: data.signer.name })}</p>

		{#if data.message}<blockquote class="note">{data.message}</blockquote>{/if}

		{#if signedNow}
			<p class="ok" role="status">
				{form?.message} <a href={data.copyUrl}>{tr('contracts.sign.copy')}</a>
			</p>
		{:else if declinedNow}
			<p class="warn" role="status">{form?.message}</p>
		{:else if data.signer.status === 'signed'}
			<p class="ok" role="status">
				{tr('contracts.sign.already', { when: when(data.signer.signedAt) })}
				<a href={data.copyUrl}>{tr('contracts.sign.copy')}</a>
			</p>
		{:else if data.signer.status === 'declined'}
			<p class="warn" role="status">{tr('contracts.sign.youDeclined')}</p>
		{:else if data.status !== 'sent'}
			<p class="warn" role="status">{tr(`contracts.sign.problem.closed`)}</p>
		{/if}

		{#if data.counterparty || data.governingLaw}
			<dl class="terms">
				{#if data.counterparty}<dt>{tr('sign.between')}</dt>
					<dd>{data.counterparty}</dd>{/if}
				{#if data.governingLaw}<dt>{tr('sign.law')}</dt>
					<dd>{data.governingLaw}</dd>{/if}
				{#if data.expiresAt && data.status === 'sent'}<dt>{tr('contracts.sign.open')}</dt>
					<dd>{when(data.expiresAt)}</dd>{/if}
			</dl>
		{/if}

		<article class="text" tabindex="0" aria-label={tr('contracts.sign.textLabel')}>
			{data.text}
		</article>

		{#if data.others.length}
			<section>
				<h2>{tr('contracts.sign.others')}</h2>
				<ul class="others">
					{#each data.others as o}
						<li>
							<span aria-hidden="true">{o.signed ? '✅' : '⏳'}</span>
							{o.name}{o.role ? ` (${o.role})` : ''}
							<span class="sub"
								>{o.signed
									? tr('contracts.signer.signed')
									: tr('contracts.signer.pending')}</span
							>
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#if data.status === 'sent' && (data.signer.status === 'pending' || data.signer.status === 'viewed') && !signedNow && !declinedNow}
			<form method="POST" action="?/sign" use:enhance={submit}>
				{#each data.fields as f (f.key)}
					<label class={f.kind === 'checkbox' ? 'check' : 'field'}>
						{#if f.kind === 'checkbox'}
							<input
								type="checkbox"
								name="f_{f.key}"
								value="yes"
								required={f.required}
							/>
							<span>{f.label}{f.required ? ' *' : ''}</span>
						{:else}
							<span>{f.label}{f.required ? ' *' : ''}</span>
							{#if f.kind === 'dropdown'}
								<select name="f_{f.key}" required={f.required}>
									<option value="">—</option>
									{#each f.options as o}<option value={o}>{o}</option>{/each}
								</select>
							{:else if f.kind === 'date'}
								<input type="date" name="f_{f.key}" required={f.required} />
							{:else if f.kind === 'initials'}
								<input
									name="f_{f.key}"
									maxlength="6"
									required={f.required}
									autocomplete="off"
								/>
							{:else}
								<input name="f_{f.key}" maxlength="500" required={f.required} />
							{/if}
						{/if}
					</label>
				{/each}
				<label class="field">
					<span>{tr('sign.typeName')} *</span>
					<input name="name" autocomplete="name" minlength="2" maxlength="100" required />
				</label>
				<label class="check econsent">
					<input type="checkbox" name="econsent" required />
					<span>{data.econsentText}</span>
				</label>
				{#if data.captureNetwork}<p class="sub">{tr('sign.networkNotice')}</p>{/if}
				{#if form && !form.success}<p class="warn" role="alert">{form.message}</p>{/if}
				<div class="actions">
					<button class="primary" type="submit" disabled={busy}
						>{tr('contracts.sign.button')}</button
					>
					<button type="button" class="ghost" onclick={() => (declining = !declining)}>
						{tr('contracts.sign.decline')}
					</button>
				</div>
			</form>

			{#if declining}
				<form method="POST" action="?/decline" use:enhance={submit} class="decline">
					<label class="field">
						<span>{tr('contracts.sign.declineReason')}</span>
						<textarea name="reason" rows="2" maxlength="500"></textarea>
					</label>
					<button class="danger" type="submit" disabled={busy}
						>{tr('contracts.sign.declineConfirm')}</button
					>
				</form>
			{/if}
		{/if}
	{/if}
</main>

<style>
	.page {
		max-width: 44rem;
		margin: 0 auto;
		padding: 2rem 1rem 4rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.sub {
		margin: 0;
		color: var(--color-text-muted);
	}
	.note {
		margin: 0;
		padding: 0.5rem 1rem;
		border-left: 3px solid var(--color-primary);
		color: var(--color-text-muted);
		white-space: pre-wrap;
	}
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
	.text {
		white-space: pre-wrap;
		word-break: break-word;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		max-height: 32rem;
		overflow: auto;
	}
	.others {
		list-style: none;
		padding: 0;
		margin: 0.5rem 0 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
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
	.actions {
		display: flex;
		gap: 0.75rem;
		flex-wrap: wrap;
	}
	.ok,
	.warn {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid currentColor;
		border-radius: var(--radius-md);
	}
	.ok {
		color: var(--color-success, #2e7d32);
	}
	.warn {
		color: var(--color-error, #d33);
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: var(--space-3) var(--space-5);
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
		text-decoration: none;
		align-self: flex-start;
	}
	.primary:disabled {
		opacity: 0.5;
	}
	.ghost {
		background: transparent;
		border: 1px solid var(--color-border);
		color: inherit;
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	.danger {
		background: transparent;
		color: var(--color-error, #d33);
		border: 1px solid currentColor;
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		cursor: pointer;
		align-self: flex-start;
	}
</style>
