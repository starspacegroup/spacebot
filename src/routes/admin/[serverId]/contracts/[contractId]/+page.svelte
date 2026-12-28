<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data } = $props();
	const tr = getTranslator();
	const c = $derived(data.contract);
	const draft = $derived(c.status === 'draft');
	const KINDS = ['text', 'checkbox', 'dropdown', 'date', 'initials'] as const;

	type SignerRow = {
		name: string;
		roleLabel: string;
		discordUserId: string;
		requireLogin: boolean;
	};
	type FieldRow = {
		signerPosition: number;
		key: string;
		label: string;
		kind: string;
		required: boolean;
		options: string;
	};

	// The editor works on copies, so typing never fights a reload.
	let signers = $state<SignerRow[]>([]);
	let fields = $state<FieldRow[]>([]);
	let links = $state<{ signerId: number; name: string; link: string }[]>([]);
	let loadedFor = $state(0);
	$effect(() => {
		if (loadedFor === c.id + c.updatedAt) return;
		loadedFor = c.id + c.updatedAt;
		signers = data.signers.map((s) => ({
			name: s.name,
			roleLabel: s.roleLabel,
			discordUserId: s.discordUserId ?? '',
			requireLogin: s.requireLogin,
		}));
		fields = data.fields.map((f) => ({ ...f, options: f.options.join(', ') }));
	});

	const payload = $derived(
		JSON.stringify({
			signers: signers.map((s) => ({
				...s,
				discordUserId: s.discordUserId || null,
			})),
			fields: fields.map((f) => ({
				...f,
				key: f.key || f.label,
				options: f.options
					.split(',')
					.map((o) => o.trim())
					.filter(Boolean),
			})),
		})
	);

	const addSigner = () => {
		if (signers.length < data.limits.signers)
			signers.push({ name: '', roleLabel: '', discordUserId: '', requireLogin: false });
	};
	const addField = () => {
		if (fields.length < data.limits.fields)
			fields.push({
				signerPosition: -1,
				key: '',
				label: '',
				kind: 'text',
				required: true,
				options: '',
			});
	};
	const move = (i: number, by: number) => {
		const j = i + by;
		if (j < 0 || j >= signers.length) return;
		[signers[i], signers[j]] = [signers[j], signers[i]];
		// fields name their signer by position, so they follow the move
		fields.forEach((f) => {
			if (f.signerPosition === i) f.signerPosition = j;
			else if (f.signerPosition === j) f.signerPosition = i;
		});
	};
	const dropSigner = (i: number) => {
		signers.splice(i, 1);
		fields = fields
			.filter((f) => f.signerPosition !== i)
			.map((f) =>
				f.signerPosition > i ? { ...f, signerPosition: f.signerPosition - 1 } : f
			);
	};
	const pick = (i: number, id: string) => {
		signers[i].discordUserId = id;
		const m = data.members.find((x) => x.id === id);
		if (m && !signers[i].name) signers[i].name = m.name;
	};

	const done =
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') {
				toast.success(String(d.message ?? ''));
				if (d.links) links = d.links;
			} else toast.error(String(d.message ?? tr('contracts.failed')));
			await invalidateAll();
		};

	const stamp = (s: number | null) => (s ? new Date(s * 1000).toLocaleString() : '');
	const copy = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			toast.success(tr('contracts.copied'));
		} catch {
			toast.error(tr('contracts.copyFailed'));
		}
	};
	const base = $derived(`/admin/${data.serverId}/contracts/${c.id}`);
	const open = (s: { status: string }) => s.status === 'pending' || s.status === 'viewed';
</script>

<svelte:head>
	<title>{c.title} · {tr('contracts.title')}</title>
</svelte:head>

<div class="page app-page">
	<a class="back" href="/admin/{data.serverId}/contracts">← {tr('contracts.title')}</a>
	<header class="head">
		<h1>{c.title}</h1>
		<span class="badge s-{c.status}">{tr(`contracts.status.${c.status}`)}</span>
	</header>

	{#if links.length}
		<section class="card token" aria-live="polite">
			<strong>{tr('contracts.linksOnce')}</strong>
			{#each links as l (l.signerId + l.link)}
				<div class="linkrow">
					{#if l.name}<span>{l.name}</span>{/if}
					<code>{l.link}</code>
					<button type="button" class="ghost" onclick={() => copy(l.link)}
						>{tr('contracts.copy')}</button
					>
				</div>
			{/each}
			<button type="button" class="ghost" onclick={() => (links = [])}
				>{tr('contracts.dismiss')}</button
			>
		</section>
	{/if}

	{#if draft}
		<form class="stack" method="POST" action="?/save" use:enhance={done}>
			<input type="hidden" name="payload" value={payload} />
			<section class="card">
				<h2>{tr('contracts.document')}</h2>
				<label class="field">
					<span>{tr('contracts.titleLabel')}</span>
					<input name="title" value={c.title} required maxlength="120" />
				</label>
				<div class="row">
					<label class="field">
						<span>{tr('contracts.counterparty')}</span>
						<input name="counterparty" value={c.counterparty} maxlength="120" />
						<small>{tr('contracts.counterpartyHelp')}</small>
					</label>
					<label class="field">
						<span>{tr('contracts.governingLaw')}</span>
						<input name="governingLaw" value={c.governingLaw} maxlength="160" />
					</label>
				</div>
				<label class="field">
					<span>{tr('contracts.body')}</span>
					<textarea name="body" rows="16" maxlength={data.limits.body} required
						>{c.body}</textarea
					>
					<small>{tr('contracts.bodyHelp')}</small>
				</label>
				<label class="field">
					<span>{tr('contracts.message')}</span>
					<textarea name="message" rows="2" maxlength="500">{c.message}</textarea>
					<small>{tr('contracts.messageHelp')}</small>
				</label>
			</section>

			<div class="col">
				<section class="card">
					<h2>{tr('contracts.signers')} ({signers.length}/{data.limits.signers})</h2>
					<div class="row">
						<label class="field">
							<span>{tr('contracts.order')}</span>
							<select name="order" value={c.order}>
								<option value="parallel">{tr('contracts.orderParallel')}</option>
								<option value="sequential">{tr('contracts.orderSequential')}</option
								>
							</select>
						</label>
					</div>
					{#each signers as s, i (i)}
						<fieldset class="signer">
							<legend>{i + 1}</legend>
							<div class="row">
								<label class="field">
									<span>{tr('contracts.signerName')}</span>
									<input bind:value={s.name} maxlength="80" required />
								</label>
								<label class="field">
									<span>{tr('contracts.signerRole')}</span>
									<input bind:value={s.roleLabel} maxlength="60" />
								</label>
							</div>
							<div class="row">
								<label class="field">
									<span>{tr('contracts.discordMember')}</span>
									<select
										value={s.discordUserId}
										onchange={(e) => pick(i, e.currentTarget.value)}
									>
										<option value="">{tr('contracts.noDiscord')}</option>
										{#each data.members as m (m.id)}<option value={m.id}
												>{m.name}</option
											>{/each}
									</select>
								</label>
								<label class="field">
									<span>{tr('contracts.discordId')}</span>
									<input
										bind:value={s.discordUserId}
										inputmode="numeric"
										maxlength="20"
										pattern="[0-9]*"
									/>
								</label>
							</div>
							<Switch
								checked={s.requireLogin}
								onchange={(v: boolean) => (s.requireLogin = v)}
								label={tr('contracts.requireLogin')}
								description={tr('contracts.requireLoginHelp')}
							/>
							<div class="inline">
								<button
									type="button"
									class="ghost"
									onclick={() => move(i, -1)}
									disabled={i === 0}>↑</button
								>
								<button
									type="button"
									class="ghost"
									onclick={() => move(i, 1)}
									disabled={i === signers.length - 1}>↓</button
								>
								<button type="button" class="danger" onclick={() => dropSigner(i)}
									>{tr('contracts.remove')}</button
								>
							</div>
						</fieldset>
					{/each}
					<button
						type="button"
						class="ghost"
						onclick={addSigner}
						disabled={signers.length >= data.limits.signers}
					>
						+ {tr('contracts.addSigner')}
					</button>
				</section>

				<section class="card">
					<h2>{tr('contracts.fields')} ({fields.length}/{data.limits.fields})</h2>
					<p class="muted">{tr('contracts.fieldsHelp')}</p>
					{#each fields as f, i (i)}
						<fieldset class="signer">
							<div class="row">
								<label class="field">
									<span>{tr('contracts.fieldLabel')}</span>
									<input bind:value={f.label} maxlength="80" required />
								</label>
								<label class="field">
									<span>{tr('contracts.fieldKind')}</span>
									<select bind:value={f.kind}>
										{#each KINDS as k (k)}<option value={k}
												>{tr(`contracts.kind.${k}`)}</option
											>{/each}
									</select>
								</label>
								<label class="field">
									<span>{tr('contracts.fieldFor')}</span>
									<select bind:value={f.signerPosition}>
										<option value={-1}>{tr('contracts.everyone')}</option>
										{#each signers as s, j (j)}<option value={j}
												>{j + 1}. {s.name || '…'}</option
											>{/each}
									</select>
								</label>
							</div>
							{#if f.kind === 'dropdown'}
								<label class="field">
									<span>{tr('contracts.options')}</span>
									<input bind:value={f.options} placeholder="A, B, C" />
								</label>
							{/if}
							<Switch
								checked={f.required}
								onchange={(v: boolean) => (f.required = v)}
								label={tr('contracts.required')}
							/>
							<button type="button" class="danger" onclick={() => fields.splice(i, 1)}
								>{tr('contracts.remove')}</button
							>
						</fieldset>
					{/each}
					<button
						type="button"
						class="ghost"
						onclick={addField}
						disabled={fields.length >= data.limits.fields}
					>
						+ {tr('contracts.addField')}
					</button>
				</section>

				<section class="card">
					<h2>{tr('contracts.delivery')}</h2>
					<div class="row">
						<label class="field">
							<span>{tr('contracts.expiryDays')}</span>
							<input
								name="expiryDays"
								type="number"
								min="0"
								max="365"
								value={c.expiryDays ?? ''}
							/>
							<small>{tr('contracts.expiryHelp')}</small>
						</label>
						<label class="field">
							<span>{tr('contracts.reminderDays')}</span>
							<input
								name="reminderDays"
								type="number"
								min="0"
								max="30"
								value={c.reminderDays}
							/>
							<small>{tr('contracts.reminderHelp')}</small>
						</label>
						<label class="field">
							<span>{tr('contracts.notifyChannel')}</span>
							<select name="notifyChannelId" value={c.notifyChannelId ?? ''}>
								<option value="">{tr('contracts.notifyDm')}</option>
								{#each data.channels as ch (ch.id)}<option value={ch.id}
										>#{ch.name}</option
									>{/each}
							</select>
						</label>
					</div>
					<Switch
						name="captureNetwork"
						checked={c.captureNetwork}
						label={tr('contracts.captureNetwork')}
						description={tr('contracts.captureNetworkHelp')}
					/>
				</section>
			</div>

			{#if data.missing.length}
				<p class="notice">{tr('contracts.beforeSend')} {data.missing.join(' ')}</p>
			{/if}

			<div class="inline sticky">
				<button class="ghost" type="submit">{tr('contracts.save')}</button>
				<button
					class="primary"
					type="submit"
					formaction="?/send"
					disabled={signers.length === 0}
					onclick={(e) => {
						if (!confirm(tr('contracts.sendConfirm', { n: signers.length })))
							e.preventDefault();
					}}>{tr('contracts.send')}</button
				>
			</div>
		</form>

		<form
			method="POST"
			action="?/delete"
			use:enhance={done}
			onsubmit={(e) => {
				if (!confirm(tr('contracts.deleteConfirm'))) e.preventDefault();
			}}
		>
			<button class="danger" type="submit">{tr('contracts.deleteDraft')}</button>
		</form>
	{:else}
		<div class="card-grid record">
			<section class="card">
				<h2>{tr('contracts.signers')}</h2>
				<ul class="signed">
					{#each data.signers as s (s.id)}
						<li>
							<div class="grow">
								<strong>{s.position + 1}. {s.name}</strong>
								{#if s.roleLabel}<span class="meta">{s.roleLabel}</span>{/if}
								<span class="meta">
									<span class="badge s-{s.status}"
										>{tr(`contracts.signer.${s.status}`)}</span
									>
									{#if s.signedAt}· {stamp(s.signedAt)}{/if}
									{#if s.viewedAt && !s.signedAt}· {tr('contracts.opened')}
										{stamp(s.viewedAt)}{/if}
									{#if s.declineReason}· “{s.declineReason}”{/if}
								</span>
							</div>
							{#if c.status === 'sent' && open(s)}
								<div class="inline">
									{#if s.discordUserId}
										<form method="POST" action="?/remind" use:enhance={done}>
											<input type="hidden" name="signerId" value={s.id} />
											<button class="ghost" type="submit"
												>{tr('contracts.remind')}</button
											>
										</form>
									{/if}
									<form method="POST" action="?/newLink" use:enhance={done}>
										<input type="hidden" name="signerId" value={s.id} />
										<button class="ghost" type="submit"
											>{tr('contracts.newLink')}</button
										>
									</form>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</section>

			<section class="card">
				<h2>{tr('contracts.actions')}</h2>
				<div class="inline">
					{#if c.status !== 'draft'}
						<a class="ghost" href="{base}/certificate.pdf"
							>{tr('contracts.certificate')}</a
						>
						<a class="ghost" href="{base}/signers.csv">{tr('contracts.csv')}</a>
					{/if}
					<form method="POST" action="?/duplicate" use:enhance={done}>
						<button class="ghost" type="submit">{tr('contracts.duplicate')}</button>
					</form>
				</div>
				<form class="inline" method="POST" action="?/saveTemplate" use:enhance={done}>
					<input
						name="name"
						placeholder={tr('contracts.templateName')}
						maxlength="80"
						required
					/>
					<button class="ghost" type="submit">{tr('contracts.saveTemplate')}</button>
				</form>
				{#if c.status === 'sent'}
					<form
						class="inline"
						method="POST"
						action="?/void"
						use:enhance={done}
						onsubmit={(e) => {
							if (!confirm(tr('contracts.voidConfirm'))) e.preventDefault();
						}}
					>
						<input
							name="reason"
							placeholder={tr('contracts.voidReason')}
							maxlength="500"
						/>
						<button class="danger" type="submit">{tr('contracts.void')}</button>
					</form>
				{/if}
			</section>

			<section class="card">
				<h2>{tr('contracts.trail')}</h2>
				<ol class="trail">
					{#each data.events as e (e.id)}
						<li>
							<time>{stamp(e.createdAt)}</time>
							<span>
								{tr(`contracts.event.${e.action}`)}
								{#if e.signerId}— {data.signers.find((s) => s.id === e.signerId)
										?.name ?? ''}{/if}
								{#if e.detail}<em>({e.detail})</em>{/if}
							</span>
						</li>
					{/each}
				</ol>
			</section>

			<section class="card">
				<h2>{tr('contracts.body')}</h2>
				<pre class="text">{c.body}</pre>
				{#if c.bodyHash}<small class="muted">SHA-256 <code>{c.bodyHash}</code></small>{/if}
			</section>
		</div>
	{/if}
</div>

<style>
	.stack {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
	}
	.head {
		display: flex;
		gap: 1rem;
		align-items: center;
		flex-wrap: wrap;
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.muted,
	.meta,
	small {
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
		gap: 1rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	textarea {
		font-family: inherit;
		resize: vertical;
	}
	.signer {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}
	.inline {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
		align-items: center;
	}
	.inline input {
		flex: 1;
		min-width: 12rem;
	}
	.sticky {
		position: sticky;
		bottom: 0;
		padding: 0.75rem 0;
		background: var(--color-background);
		border-top: 1px solid var(--color-border);
	}
	.notice {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-warning, #d90);
		border-radius: var(--radius-md);
	}
	.token {
		border-color: var(--color-warning, #d90);
	}
	.linkrow {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.linkrow code {
		word-break: break-all;
		user-select: all;
		flex: 1;
		min-width: 14rem;
	}
	.badge {
		font-size: 0.8rem;
		padding: var(--space-1) var(--space-3);
		border-radius: var(--radius-full);
		border: 1px solid var(--color-border);
		white-space: nowrap;
	}
	.s-sent,
	.s-viewed {
		border-color: var(--color-primary);
		color: var(--color-primary);
	}
	.s-completed,
	.s-signed {
		border-color: var(--color-success, #2e7d32);
		color: var(--color-success, #2e7d32);
	}
	.s-declined,
	.s-voided,
	.s-expired {
		border-color: var(--color-error, #d33);
		color: var(--color-error, #d33);
	}
	.signed,
	.trail {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.signed li {
		display: flex;
		gap: 1rem;
		align-items: center;
		justify-content: space-between;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		flex-wrap: wrap;
	}
	.grow {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
		min-width: 0;
	}
	.trail li {
		display: flex;
		gap: 1rem;
		font-size: 0.9rem;
	}
	.trail time {
		color: var(--color-text-muted);
		white-space: nowrap;
	}
	.text {
		white-space: pre-wrap;
		word-break: break-word;
		margin: 0;
		font-family: inherit;
		max-height: 30rem;
		overflow: auto;
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.5rem 1rem;
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
	}
	.primary:disabled,
	.ghost:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.ghost {
		background: transparent;
		border: 1px solid var(--color-border);
		color: inherit;
		padding: var(--space-2) var(--space-4);
		border-radius: var(--radius-md);
		cursor: pointer;
		text-decoration: none;
		font-size: inherit;
	}
	.danger {
		background: transparent;
		color: var(--color-error, #d33);
		border: 1px solid currentColor;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
		align-self: flex-start;
	}

	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}

	.stack {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-5);
		align-items: start;
	}
	.stack > *,
	.col,
	.record > * {
		min-width: 0;
	}
	.col {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}
	.record {
		--card-min: 30rem;
	}
	@media (min-width: 1200px) {
		.stack {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		}
		.stack > .notice,
		.stack > .sticky {
			grid-column: 1 / -1;
		}
	}
</style>
