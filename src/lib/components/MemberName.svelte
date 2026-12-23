<script lang="ts">
	/**
	 * A member's name, wherever one is shown. It reads as their current nickname in the
	 * server, and hovering or focusing it opens a card with the rest of their details.
	 * Without a server or an id it is just the text.
	 */
	import { memberInfo, type MemberCard } from '$lib/members/member-info.js';
	import { parseUTCDate } from '$lib/timezone.js';
	import { getAvatarUrl } from '$lib/utils/avatar.js';

	const {
		serverId = null,
		id = null,
		name,
		avatar = null,
		discriminator = '0',
		bot = false,
		info = null,
		facts = [],
		moderation = true,
	}: {
		serverId?: string | null;
		id?: string | null;
		/** The name already on the page; shown until the current one arrives. */
		name: string;
		avatar?: string | null;
		discriminator?: string;
		bot?: boolean;
		/** Details the page already has, so none are fetched. */
		info?: Partial<MemberCard> | null;
		/** Extra rows for this page's card, such as time in voice. */
		facts?: [string, string][];
		/** Show the moderator buttons on the card. The server still checks who is asking. */
		moderation?: boolean;
	} = $props();

	let fetched = $state<MemberCard | null>(null);
	const card: Partial<MemberCard> | null = $derived(
		info ? { ...fetched, ...info, warnings: fetched?.warnings ?? info.warnings } : fetched
	);
	const shown = $derived(card?.name || name);

	$effect(() => {
		fetched = null;
		if (!serverId || !id) return;
		let live = true;
		memberInfo(serverId, id).then((c) => {
			if (live) fetched = c;
		});
		return () => {
			live = false;
		};
	});

	const CARD_W = 288;
	let spot = $state<{ x: number; y: number } | null>(null);
	/** Open until dismissed: set by a click, or while a moderator form is in use. */
	let pinned = $state(false);
	let closeTimer: ReturnType<typeof setTimeout> | undefined;
	let root = $state<HTMLElement | null>(null);
	let cardEl = $state<HTMLElement | null>(null);
	const uid = $props.id();

	function open(el: HTMLElement) {
		clearTimeout(closeTimer);
		if (spot) return;
		const r = el.getBoundingClientRect();
		const x = Math.min(Math.max(8, r.left), window.innerWidth - CARD_W - 8);
		const below = r.bottom + 6;
		// Above the name when there is no room below it.
		const y = below + 280 > window.innerHeight ? Math.max(8, r.top - 6 - 260) : below;
		spot = { x, y };
	}

	/** Leaving the name or the card closes it after a moment, unless it is pinned. */
	function leave() {
		clearTimeout(closeTimer);
		closeTimer = setTimeout(() => {
			if (!pinned) spot = null;
		}, 150);
	}

	function close() {
		pinned = false;
		spot = null;
		mode = null;
		note = null;
	}

	// ---- moderator actions ----
	type Mode = 'warn' | 'timeout' | 'kick' | 'ban';
	let mode = $state<Mode | null>(null);
	let reason = $state('');
	let minutes = $state(60);
	let deleteDays = $state(0);
	let busy = $state(false);
	let note = $state<{ ok: boolean; text: string } | null>(null);

	const VERB: Record<Mode, string> = {
		warn: 'Warn',
		timeout: 'Time out',
		kick: 'Kick',
		ban: 'Ban',
	};
	const DONE: Record<Mode, string> = {
		warn: 'Warned',
		timeout: 'Timed out',
		kick: 'Kicked',
		ban: 'Banned',
	};
	/** Warnings given from this card since it loaded. */
	let warnedNow = $state(0);

	function choose(next: Mode) {
		mode = mode === next ? null : next;
		pinned = mode !== null || pinned;
		note = null;
	}

	async function confirm() {
		if (!mode || !serverId || !id || busy) return;
		busy = true;
		note = null;
		const done = mode;
		try {
			const res = await fetch(`/api/admin/${serverId}/moderate`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: done,
					user_id: id,
					reason,
					minutes,
					delete_days: deleteDays,
				}),
			});
			const body = await res.json().catch(() => ({}));
			if (res.ok) {
				if (done === 'warn') warnedNow += 1;
				note = { ok: true, text: `${DONE[done]} ${shown}.` };
				mode = null;
				reason = '';
			} else {
				note = { ok: false, text: body.error || 'That did not work.' };
			}
		} catch {
			note = { ok: false, text: 'Could not reach the server.' };
		} finally {
			busy = false;
		}
	}

	function onWindowClick(e: MouseEvent) {
		if (!pinned) return;
		const t = e.target as Node;
		if (root?.contains(t) || cardEl?.contains(t)) return;
		close();
	}

	function day(iso: string | null | undefined) {
		const d = iso ? parseUTCDate(iso) : null;
		return d
			? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
			: null;
	}
</script>

<svelte:window onclick={onWindowClick} />

{#if serverId && id}
	<a
		bind:this={root}
		class="mn"
		href="/admin/{serverId}/members/{id}"
		aria-expanded={spot ? 'true' : 'false'}
		aria-describedby={spot ? `mn-${uid}` : undefined}
		onmouseenter={(e) => open(e.currentTarget)}
		onmouseleave={leave}
		onfocus={(e) => open(e.currentTarget)}
		onblur={() => !pinned && leave()}
		onkeydown={(e) => e.key === 'Escape' && close()}>{shown}</a
	>
	{#if spot}
		<div
			bind:this={cardEl}
			id="mn-{uid}"
			class="mn-card"
			role="dialog"
			aria-label="{shown}, member details"
			tabindex="-1"
			style="left:{spot.x}px;top:{spot.y}px"
			onmouseenter={() => clearTimeout(closeTimer)}
			onmouseleave={leave}
		>
			<div class="mn-top">
				<img
					class="mn-av"
					src={getAvatarUrl(id, card?.avatar ?? avatar, discriminator, 128, true)}
					alt=""
					width="56"
					height="56"
				/>
				<div class="mn-who">
					<strong>{shown}</strong>
					{#if card?.global_name && card.global_name !== shown}
						<span>{card.global_name}</span>
					{/if}
					<span
						>{card?.username ? `@${card.username}` : ''}{bot
							? ' · bot'
							: ''}{card?.owner ? ' · owner' : ''}</span
					>
				</div>
			</div>
			<dl class="mn-facts">
				{#each facts as [label, value] (label)}
					<dt>{label}</dt>
					<dd>{value}</dd>
				{/each}
				{#if (card?.warnings?.count ?? 0) + warnedNow > 0}
					<dt>Warnings</dt>
					<dd>{(card?.warnings?.count ?? 0) + warnedNow}</dd>
				{/if}
				{#if day(card?.joined_at)}
					<dt>Joined</dt>
					<dd>{day(card?.joined_at)}</dd>
				{/if}
				{#if day(card?.boosting_since)}
					<dt>Boosting</dt>
					<dd>since {day(card?.boosting_since)}</dd>
				{/if}
				<dt>ID</dt>
				<dd class="mn-id">{id}</dd>
			</dl>
			{#if card?.warnings?.recent?.length}
				<ul class="mn-warns">
					{#each card.warnings.recent as w, i (i)}
						<li>
							<span>{w.reason}</span>
							<small>{day(w.at)}{w.by ? ` · ${w.by}` : ''}</small>
						</li>
					{/each}
				</ul>
			{/if}
			{#if card?.roles?.length}
				<ul class="mn-roles">
					{#each card.roles.slice(0, 12) as role, i (i)}
						<li style:--role={role.color ?? 'var(--color-text-muted)'}>{role.name}</li>
					{/each}
					{#if card.roles.length > 12}
						<li>+{card.roles.length - 12}</li>
					{/if}
				</ul>
			{/if}
			{#if moderation}
				<div class="mn-mod">
					<div class="mn-mod-buttons">
						{#each ['warn', 'timeout', 'kick', 'ban'] as const as m (m)}
							<button
								type="button"
								class="mn-btn"
								class:on={mode === m}
								class:danger={m === 'kick' || m === 'ban'}
								onclick={() => choose(m)}>{VERB[m]}</button
							>
						{/each}
					</div>
					{#if mode}
						<form
							class="mn-form"
							onsubmit={(e) => {
								e.preventDefault();
								confirm();
							}}
						>
							{#if mode === 'timeout'}
								<label>
									For
									<select bind:value={minutes}>
										<option value={5}>5 minutes</option>
										<option value={60}>1 hour</option>
										<option value={1440}>1 day</option>
										<option value={10080}>1 week</option>
										<option value={40320}>28 days (the most)</option>
									</select>
								</label>
							{/if}
							{#if mode === 'ban'}
								<label>
									Delete their messages from
									<select bind:value={deleteDays}>
										<option value={0}>none</option>
										<option value={1}>the last day</option>
										<option value={7}>the last 7 days</option>
									</select>
								</label>
							{/if}
							<input
								type="text"
								placeholder={mode === 'warn'
									? 'Reason (required)'
									: 'Reason (goes in the audit log)'}
								required={mode === 'warn'}
								maxlength="400"
								bind:value={reason}
							/>
							<button type="submit" class="mn-btn danger on" disabled={busy}>
								{busy ? 'Working…' : `${VERB[mode]} ${shown}`}
							</button>
						</form>
					{/if}
					{#if note}
						<p class="mn-note" class:bad={!note.ok} role="status">{note.text}</p>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
{:else}
	{name}
{/if}

<style>
	.mn {
		color: inherit;
		text-decoration: none;
		border-radius: 3px;
	}
	.mn:hover,
	.mn:focus-visible {
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	.mn-card {
		position: fixed;
		z-index: 1000;
		width: 18rem;
		padding: 1rem 1rem;
		background: var(--color-surface-elevated);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: 0 8px 24px rgb(0 0 0 / 0.35);
		font-size: 1rem;
		font-weight: 400;
		text-align: left;
		white-space: normal;
	}
	.mn-top {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		margin-bottom: 0.75rem;
	}
	.mn-av {
		width: 3.5rem;
		height: 3.5rem;
		border-radius: 50%;
		object-fit: cover;
	}
	.mn-who {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.mn-who span {
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}
	.mn-facts {
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 0.25rem 0.75rem;
		margin: 0;
		font-size: 0.82rem;
	}
	.mn-facts dt {
		color: var(--color-text-muted);
	}
	.mn-facts dd {
		margin: 0;
	}
	.mn-id {
		font-variant-numeric: tabular-nums;
		font-size: 0.75rem;
	}
	.mn-warns {
		list-style: none;
		margin: 0.5rem 0 0;
		padding: 0;
		font-size: 0.78rem;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.mn-warns li {
		display: flex;
		flex-direction: column;
		overflow-wrap: anywhere;
	}
	.mn-warns small {
		color: var(--color-text-muted);
	}
	.mn-roles {
		list-style: none;
		margin: 0.75rem 0 0;
		padding: 0;
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem;
	}
	.mn-roles li {
		font-size: 0.72rem;
		padding: 0.125rem 0.5rem;
		border: 1px solid var(--role);
		border-radius: 999px;
	}
	.mn-mod {
		margin-top: 0.75rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-border);
	}
	.mn-mod-buttons {
		display: flex;
		gap: 0.5rem;
	}
	.mn-btn {
		padding: 0.25rem 0.75rem;
		font: inherit;
		font-size: 0.8rem;
		color: inherit;
		background: transparent;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
	}
	.mn-btn:hover,
	.mn-btn.on {
		border-color: var(--color-primary);
	}
	.mn-btn.danger.on {
		border-color: #ef4444;
		color: #ef4444;
	}
	.mn-btn:disabled {
		opacity: 0.6;
		cursor: wait;
	}
	.mn-form {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		margin-top: 0.5rem;
		font-size: 0.8rem;
	}
	.mn-form label {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}
	.mn-form select,
	.mn-form input {
		font: inherit;
		color: inherit;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.25rem 0.5rem;
		min-width: 0;
	}
	.mn-note {
		margin: 0.5rem 0 0;
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}
	.mn-note.bad {
		color: #ef4444;
	}
</style>
