<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';

	const { data } = $props();
	const tr = getTranslator();
	const atLimit = $derived(data.releases.length >= data.limits.releases);
	let newToken = $state('');

	const done =
		(after?: (data: any) => void) =>
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') {
				toast.success(String(d.message ?? ''));
				after?.(d);
			} else toast.error(String(d.message ?? tr('releases.saveFailed')));
			await invalidateAll();
		};
</script>

<svelte:head>
	<title>{tr('releases.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<header class="head">
		<div>
			<h1>🎙️ {tr('releases.title')}</h1>
			<p class="sub">{tr('releases.intro')}</p>
		</div>
	</header>

	{#if !data.commandOn}
		<p class="notice">
			{tr('releases.commandOff')}
			<a href="/admin/{data.serverId}/commands">{tr('releases.openCommands')} →</a>
		</p>
	{/if}

	<div class="card-columns">
		<form class="card" method="POST" action="?/settings" use:enhance={done()}>
			<h2>{tr('releases.settings')}</h2>
			<Switch
				name="enabled"
				checked={data.settings.enabled}
				label={tr('releases.featureOn')}
				description={tr('releases.featureOnHelp')}
			/>

			<label class="field">
				<span>{tr('releases.hostRoles')}</span>
				<select name="hostRoleIds" multiple size="4">
					{#each data.pickers.roles as r (r.id)}
						<option value={r.id} selected={data.settings.hostRoleIds.includes(r.id)}
							>{r.name}</option
						>
					{/each}
				</select>
				<small>{tr('releases.hostRolesHelp')}</small>
			</label>

			<div class="row">
				<label class="field">
					<span>{tr('releases.hostChannel')}</span>
					<select name="hostChannelId">
						<option value="">{tr('releases.none')}</option>
						{#each data.pickers.textChannels as c (c.id)}
							<option value={c.id} selected={data.settings.hostChannelId === c.id}
								>#{c.name}</option
							>
						{/each}
					</select>
				</label>
				<label class="field">
					<span>{tr('releases.hostPing')}</span>
					<select name="hostPingRoleId">
						<option value="">{tr('releases.none')}</option>
						{#each data.pickers.roles as r (r.id)}
							<option value={r.id} selected={data.settings.hostPingRoleId === r.id}
								>{r.name}</option
							>
						{/each}
					</select>
				</label>
			</div>

			<fieldset>
				<legend>{tr('releases.notify')}</legend>
				{#each data.notifyEvents as ev (ev)}
					<label class="check">
						<input
							type="checkbox"
							name="notifyOn"
							value={ev}
							checked={data.settings.notifyOn.includes(ev)}
						/>
						<span>{tr(`releases.notify.${ev}`)}</span>
					</label>
				{/each}
			</fieldset>

			<label class="field narrow">
				<span>{tr('releases.retention')}</span>
				<input
					type="number"
					name="retentionDays"
					min="1"
					max="3650"
					value={data.settings.retentionDays ?? ''}
					placeholder={tr('releases.keepForever')}
				/>
				<small>{tr('releases.retentionHelp')}</small>
			</label>
			<button class="primary" type="submit">{tr('releases.save')}</button>
		</form>

		<section class="card">
			<div class="split">
				<h2>{tr('releases.list')}</h2>
				{#if atLimit}<span class="hint"
						>{tr('releases.atLimit', { n: data.limits.releases })}</span
					>{/if}
			</div>
			{#each data.releases as r (r.id)}
				<a class="item" href="/admin/{data.serverId}/releases/{r.id}">
					<strong>{r.name}</strong>
					<span class="meta">
						{r.enabled ? tr('releases.on') : tr('releases.off')} · {tr(
							'releases.signedCount',
							{ n: r.signed }
						)}
						{#if r.live}· 🔴 {tr('releases.live')}{/if}
					</span>
				</a>
			{:else}
				<p class="muted">{tr('releases.empty')}</p>
			{/each}
			{#if !atLimit}
				<form class="inline" method="POST" action="?/create" use:enhance={done()}>
					<input
						name="name"
						placeholder={tr('releases.newName')}
						maxlength="60"
						required
					/>
					<button class="primary" type="submit">+ {tr('releases.new')}</button>
				</form>
			{/if}
		</section>

		<a class="card linked" href="/admin/{data.serverId}/releases/brand">
			<h2>🎨 {tr('brand.link')} →</h2>
			<p class="sub">{tr('brand.linkHelp')}</p>
		</a>

		<a class="card linked" href="/admin/{data.serverId}/releases/youtube">
			<h2>▶️ {tr('youtube.link')} →</h2>
			<p class="sub">{tr('youtube.linkHelp')}</p>
		</a>

		<section class="card">
			<h2>{tr('releases.usage')}</h2>
			<p class="sub">{tr('releases.usageHelp')}</p>
			{#each data.usage as u (u.kind)}
				<div class="item plain">
					<span>{tr(`releases.usage.${u.kind}`)}: {u.quantity} {u.unit}</span>
					<strong>{u.owed}</strong>
				</div>
			{:else}
				<p class="muted">{tr('releases.noUsage')}</p>
			{/each}
			<p class="hint">
				{data.account.enabled ? tr('releases.hostedOn') : tr('releases.hostedOff')}
				· {tr('releases.spentThisMonth')}: {data.account.spent}
			</p>
			<form class="inline" method="POST" action="?/usageCap" use:enhance={done()}>
				<label class="field narrow">
					<span>{tr('releases.cap')}</span>
					<input
						type="number"
						name="capDollars"
						min="0"
						max="1000"
						step="0.01"
						value={data.account.capDollars}
					/>
				</label>
				<button class="primary" type="submit">{tr('releases.save')}</button>
			</form>
			{#if data.isSuperAdmin}
				<form method="POST" action="?/usageAccess" use:enhance={done()}>
					<Switch
						name="enabled"
						checked={data.account.enabled}
						label={tr('releases.hostedSwitch')}
						onchange={(_checked, e) => e.currentTarget.form?.requestSubmit()}
					/>
				</form>
			{/if}
		</section>

		<section class="card">
			<h2>{tr('releases.agents')}</h2>
			<p class="sub">{tr('releases.agentsHelp')}</p>
			{#if newToken}
				<div class="token">
					<strong>{tr('releases.tokenOnce')}</strong>
					<code>{newToken}</code>
				</div>
			{/if}
			{#each data.agents as a (a.id)}
				<div class="item plain">
					<span>
						<strong>{a.name}</strong>
						<span class="meta">
							{a.tokenPrefix}… · {a.lastSeenAt
								? tr('releases.seen', {
										when: new Date(a.lastSeenAt * 1000).toLocaleString(),
									})
								: tr('releases.neverSeen')}
						</span>
					</span>
					<form method="POST" action="?/agentRevoke" use:enhance={done()}>
						<input type="hidden" name="id" value={a.id} />
						<button class="danger" type="submit">{tr('releases.revoke')}</button>
					</form>
				</div>
			{/each}
			{#if data.agents.length < data.limits.agents}
				<form
					class="inline"
					method="POST"
					action="?/agentCreate"
					use:enhance={done((d) => (newToken = d.token ?? ''))}
				>
					<input
						name="name"
						placeholder={tr('releases.agentName')}
						maxlength="60"
						required
					/>
					<button class="primary" type="submit">+ {tr('releases.agentNew')}</button>
				</form>
			{/if}
			<p class="hint">{tr('releases.agentsDocs')}</p>
		</section>
	</div>
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.sub,
	.hint,
	.muted,
	small {
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.sub {
		margin: 0.25rem 0 0;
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
	.linked {
		text-decoration: none;
		color: inherit;
		gap: 0.25rem;
	}
	.linked:hover {
		border-color: var(--color-primary);
	}
	.notice {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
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
	.field.narrow {
		max-width: 12rem;
	}
	.check {
		display: flex;
		gap: 0.5rem;
		align-items: flex-start;
	}
	fieldset {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.5rem 1rem;
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem 1.5rem;
	}
	.split,
	.item {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		align-items: center;
	}
	.item {
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		color: inherit;
	}
	.meta {
		display: block;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.inline {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}
	.inline input {
		flex: 1;
		min-width: 12rem;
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
	.danger {
		background: transparent;
		color: var(--color-error, #d33);
		border: 1px solid currentColor;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	.token {
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-warning, #d90);
		border-radius: var(--radius-md);
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.token code {
		word-break: break-all;
		user-select: all;
	}

	.head .sub {
		max-width: 80ch;
	}

	.item > span {
		min-width: 0;
		overflow-wrap: anywhere;
	}
</style>
