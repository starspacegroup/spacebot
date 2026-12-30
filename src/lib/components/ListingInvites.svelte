<script lang="ts">
	import { onMount } from 'svelte';
	import { toast } from '$lib/toast.svelte.js';
	import { getTranslator } from '$lib/i18n.js';

	interface Invite {
		code: string;
		url: string;
		channelName: string | null;
		uses: number | null;
		createdAt: string | null;
		expiresAt: string | null;
	}

	const tr = getTranslator();
	const {
		serverId,
		current,
		onuse,
	}: { serverId: string; current: string; onuse: (url: string) => void } = $props();

	let invites = $state<Invite[]>([]);
	let channels = $state<{ id: string; name: string }[]>([]);
	let presses = $state<{ total: number; recent: number } | null>(null);
	let channelId = $state('');
	let loading = $state(true);
	let busy = $state(false);
	let problem = $state('');
	/** The invite waiting for a second press before it is deleted. */
	let confirming = $state('');

	const inUse = (i: Invite) => current.trim().replace(/\/$/, '').endsWith(`/${i.code}`);
	const outside = $derived(
		Boolean(current.trim()) && !loading && !problem && !invites.some(inUse)
	);

	async function call(method: string, body?: unknown) {
		const res = await fetch(`/api/admin/${serverId}/listing/invite`, {
			method,
			headers: body ? { 'content-type': 'application/json' } : undefined,
			body: body ? JSON.stringify(body) : undefined,
		});
		const json = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(json?.error || tr('listing.inviteFailed'));
		return json;
	}

	async function load() {
		loading = true;
		problem = '';
		try {
			const data = await call('GET');
			invites = data.invites ?? [];
			channels = data.channels ?? [];
			presses = data.presses ?? null;
		} catch (error) {
			problem = (error as Error).message;
		} finally {
			loading = false;
		}
	}

	async function create() {
		busy = true;
		try {
			const { invite } = await call('POST', { channelId });
			invites = [invite, ...invites];
			// A listing with no link yet has nothing to protect, so it takes the new one.
			if (!current.trim()) onuse(invite.url);
			toast.success(tr('listing.inviteCreated'));
		} catch (error) {
			toast.error((error as Error).message);
		} finally {
			busy = false;
		}
	}

	async function remove(code: string) {
		if (confirming !== code) {
			confirming = code;
			return;
		}
		busy = true;
		try {
			await call('DELETE', { code });
			invites = invites.filter((i) => i.code !== code);
		} catch (error) {
			toast.error((error as Error).message);
		} finally {
			busy = false;
			confirming = '';
		}
	}

	const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '');

	onMount(load);
</script>

<div class="invites">
	<div>
		<h3>{tr('listing.invitesTitle')}</h3>
		<p>{tr('listing.invitesDesc')}</p>
	</div>

	{#if loading}
		<p>{tr('listing.inviteWorking')}</p>
	{:else if problem}
		<p class="problem" role="alert">{problem}</p>
		<button type="button" class="act" onclick={load}>{tr('listing.invitesRetry')}</button>
	{:else}
		{#if presses}
			<p>
				{tr('listing.invitesPresses', { recent: presses.recent, total: presses.total })}
			</p>
		{/if}
		{#if outside}
			<p>{tr('listing.invitesOutside')}</p>
		{/if}

		<div class="new">
			<select bind:value={channelId} aria-label={tr('listing.invitesChannel')}>
				<option value="">{tr('listing.invitesAnyChannel')}</option>
				{#each channels as channel (channel.id)}
					<option value={channel.id}>#{channel.name}</option>
				{/each}
			</select>
			<button type="button" class="act" onclick={create} disabled={busy}>
				{tr('listing.inviteButton')}
			</button>
		</div>

		<ul>
			{#each invites as invite (invite.code)}
				<li class:current={inUse(invite)}>
					<div class="what">
						<a href={invite.url} target="_blank" rel="noopener noreferrer"
							>discord.gg/{invite.code}</a
						>
						<span>
							{invite.channelName ? `#${invite.channelName} · ` : ''}
							{tr('listing.invitesUses', { count: invite.uses ?? '?' })}
							{invite.createdAt ? ` · ${day(invite.createdAt)}` : ''}
							{invite.expiresAt
								? ` · ${tr('listing.invitesExpires', { date: day(invite.expiresAt) })}`
								: ''}
						</span>
					</div>
					{#if inUse(invite)}
						<strong>{tr('listing.invitesInUse')}</strong>
					{:else}
						<button type="button" class="act" onclick={() => onuse(invite.url)}>
							{tr('listing.invitesUse')}
						</button>
						<button
							type="button"
							class="act danger"
							disabled={busy}
							onclick={() => remove(invite.code)}
							onblur={() => (confirming = '')}
						>
							{confirming === invite.code
								? tr('listing.invitesConfirm')
								: tr('listing.invitesDelete')}
						</button>
					{/if}
				</li>
			{:else}
				<li class="none">{tr('listing.invitesNone')}</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.invites {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		border-top: 1px solid var(--color-border);
		padding-top: var(--space-4);
	}
	h3,
	p {
		margin: 0;
	}
	p {
		color: var(--color-text-secondary);
	}
	.problem {
		color: var(--color-danger-text);
	}
	.new,
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	li {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: var(--space-3);
	}
	li.current {
		border-color: var(--color-primary);
	}
	.what {
		flex: 1 1 14rem;
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.what span {
		color: var(--color-text-secondary);
	}
	select {
		min-width: 14rem;
		max-width: 100%;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: var(--color-background-alt);
		color: var(--color-text);
		font: inherit;
		padding: var(--space-2) var(--space-3);
		cursor: pointer;
	}
	select:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: 1px;
	}
	.act {
		font: inherit;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: transparent;
		color: inherit;
		padding: var(--space-2) var(--space-3);
		cursor: pointer;
	}
	.act:disabled {
		opacity: 0.6;
		cursor: default;
	}
	.danger {
		color: var(--color-danger-text);
	}
</style>
