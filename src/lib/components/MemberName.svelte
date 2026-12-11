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
	} = $props();

	let fetched = $state<MemberCard | null>(null);
	const card: Partial<MemberCard> | null = $derived(info ?? fetched);
	const shown = $derived(card?.name || name);

	$effect(() => {
		fetched = null;
		if (info || !serverId || !id) return;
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
	const uid = $props.id();

	function open(el: HTMLElement) {
		const r = el.getBoundingClientRect();
		const x = Math.min(Math.max(8, r.left), window.innerWidth - CARD_W - 8);
		const below = r.bottom + 6;
		// Above the name when there is no room below it.
		const y = below + 280 > window.innerHeight ? Math.max(8, r.top - 6 - 260) : below;
		spot = { x, y };
	}

	function day(iso: string | null | undefined) {
		const d = iso ? parseUTCDate(iso) : null;
		return d
			? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
			: null;
	}
</script>

{#if serverId && id}
	<span
		class="mn"
		role="button"
		tabindex="0"
		aria-describedby={spot ? `mn-${uid}` : undefined}
		onmouseenter={(e) => open(e.currentTarget)}
		onmouseleave={() => (spot = null)}
		onfocus={(e) => open(e.currentTarget)}
		onblur={() => (spot = null)}
		onkeydown={(e) => e.key === 'Escape' && (spot = null)}>{shown}</span
	>
	{#if spot}
		<div id="mn-{uid}" class="mn-card" role="tooltip" style="left:{spot.x}px;top:{spot.y}px">
			<div class="mn-top">
				<img
					class="mn-av"
					src={getAvatarUrl(id, card?.avatar ?? avatar, discriminator, 128)}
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
		</div>
	{/if}
{:else}
	{name}
{/if}

<style>
	.mn {
		cursor: default;
		border-radius: 3px;
	}
	.mn:hover,
	.mn:focus-visible {
		text-decoration: underline dotted;
		text-underline-offset: 3px;
	}
	.mn-card {
		position: fixed;
		z-index: 1000;
		width: 18rem;
		padding: 0.9rem 1rem;
		background: var(--color-surface-elevated);
		color: var(--color-text);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: 0 8px 24px rgb(0 0 0 / 0.35);
		pointer-events: none;
		font-size: 1rem;
		font-weight: 400;
		text-align: left;
		white-space: normal;
	}
	.mn-top {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		margin-bottom: 0.7rem;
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
		gap: 0.2rem 0.75rem;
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
	.mn-roles {
		list-style: none;
		margin: 0.7rem 0 0;
		padding: 0;
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem;
	}
	.mn-roles li {
		font-size: 0.72rem;
		padding: 0.1rem 0.5rem;
		border: 1px solid var(--role);
		border-radius: 999px;
	}
</style>
