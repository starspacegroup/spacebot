<script lang="ts">
	import { onMount } from 'svelte';
	import { memberAvatar } from '$lib/members/avatar-action.js';
	import { parseUTCDate } from '$lib/timezone.js';

	const { data } = $props();

	type Ban = {
		id: string;
		name: string;
		username: string | null;
		avatar: string | null;
		discriminator: string;
		reason: string | null;
	};

	let bans = $state<Ban[]>([]);
	let loading = $state(true);
	let error = $state('');
	let query = $state('');
	let busy = $state<string | null>(null);
	let note = $state('');

	const shown = $derived(
		bans.filter((b) => {
			const q = query.trim().toLowerCase();
			return (
				!q ||
				b.name.toLowerCase().includes(q) ||
				b.username?.toLowerCase().includes(q) ||
				b.id.includes(q) ||
				b.reason?.toLowerCase().includes(q)
			);
		})
	);

	async function load() {
		loading = true;
		error = '';
		try {
			const res = await fetch(`/api/admin/${data.serverId}/bans`);
			const body = await res.json().catch(() => ({}));
			if (!res.ok) error = body.error || 'Could not load the bans.';
			else bans = body.bans ?? [];
		} catch {
			error = 'Could not reach the server.';
		}
		loading = false;
	}

	async function unban(b: Ban) {
		busy = b.id;
		note = '';
		try {
			const res = await fetch(`/api/admin/${data.serverId}/moderate`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'unban',
					user_id: b.id,
					reason: 'Unbanned from the dashboard',
				}),
			});
			const body = await res.json().catch(() => ({}));
			if (res.ok) {
				bans = bans.filter((x) => x.id !== b.id);
				note = `Unbanned ${b.name}.`;
			} else {
				note = body.error || 'That did not work.';
			}
		} catch {
			note = 'Could not reach the server.';
		}
		busy = null;
	}

	function when(iso: string) {
		const d = parseUTCDate(iso);
		return d ? d.toLocaleString() : iso;
	}

	onMount(load);
</script>

<svelte:head><title>Moderation</title></svelte:head>

<div class="mod app-page">
	<a href="/admin/{data.serverId}" class="back">← Back to dashboard</a>
	<h1>Moderation</h1>
	<p class="lede">
		Bans, and the warnings moderators have given. Hover a member's name anywhere in the
		dashboard to warn, time out, kick or ban them.
	</p>

	<div class="card-grid sides">
		<section class="card">
			<header>
				<h2>Banned <span class="count">{loading ? '' : bans.length}</span></h2>
				<input
					type="search"
					placeholder="Find a ban"
					aria-label="Find a ban"
					bind:value={query}
				/>
			</header>
			{#if note}<p class="note" role="status">{note}</p>{/if}
			{#if loading}
				<p class="muted">Loading…</p>
			{:else if error}
				<p class="bad">{error}</p>
			{:else if shown.length === 0}
				<p class="muted">{query.trim() ? 'No one matches that.' : 'No one is banned.'}</p>
			{:else}
				<ul class="rows">
					{#each shown as b (b.id)}
						<li>
							<img
								use:memberAvatar={{
									serverId: data.serverId,
									id: b.id,
									avatar: b.avatar,
									discriminator: b.discriminator,
									size: 64,
								}}
								alt=""
								width="32"
								height="32"
								loading="lazy"
							/>
							<div class="who">
								<strong>{b.name}</strong>
								<span class="muted"
									>{b.username ? `@${b.username} · ` : ''}{b.id}</span
								>
								{#if b.reason}<span class="why">{b.reason}</span>{/if}
							</div>
							<button type="button" disabled={busy === b.id} onclick={() => unban(b)}>
								{busy === b.id ? 'Working…' : 'Unban'}
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</section>

		<section class="card">
			<header>
				<h2>Recent warnings <span class="count">{data.warnings.length}</span></h2>
			</header>
			{#if data.warnings.length === 0}
				<p class="muted">No warnings yet.</p>
			{:else}
				<ul class="rows">
					{#each data.warnings as w (w.id)}
						<li>
							<div class="who">
								<strong
									><a href="/admin/{data.serverId}/members/{w.user_id}"
										>{w.name}</a
									></strong
								>
								<span class="why">{w.reason}</span>
								<span class="muted"
									>{when(w.at)}{w.by ? ` · by ${w.by}` : ''} · {w.source}</span
								>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	</div>
</div>

<style>
	.mod {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
	}
	h1 {
		margin: 0;
	}
	.lede {
		margin: 0;
		color: var(--color-text-muted);
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem 1.25rem;
	}
	header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		margin-bottom: 0.75rem;
	}
	h2 {
		margin: 0;
		font-size: 1.05rem;
	}
	.count {
		font-size: 0.8rem;
		font-weight: 500;
		color: var(--color-text-muted);
		margin-left: 0.5rem;
	}
	input[type='search'] {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		color: inherit;
		font: inherit;
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.rows li {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}
	.rows img {
		border-radius: 50%;
	}
	.who {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.why {
		font-size: 0.9rem;
	}
	.muted {
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}
	.bad {
		color: #ef4444;
	}
	.note {
		margin: 0 0 0.5rem;
		font-size: 0.9rem;
	}
	button {
		padding: 0.25rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
	}
	button:hover {
		border-color: var(--color-primary);
	}
	button:disabled {
		opacity: 0.6;
		cursor: wait;
	}
	a {
		color: inherit;
	}

	.lede {
		max-width: 80ch;
	}
	.sides {
		--card-min: 30rem;
		grid-template-columns: repeat(auto-fit, minmax(min(var(--card-min), 100%), 1fr));
	}
</style>
