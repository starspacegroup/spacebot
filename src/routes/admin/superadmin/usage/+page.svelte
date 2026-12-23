<script lang="ts">
	const { data } = $props();

	const bucketName = (id: string) =>
		id === 'dm' ? 'Direct messages (no server)' : id === 'platform' ? 'SpaceBot itself' : id;
</script>

<svelte:head><title>Usage and spend · Superadmin</title></svelte:head>

<section class="usage">
	<header>
		<h1>Usage and spend</h1>
		<p class="muted">
			What servers used in {data.month} that costs SpaceBot money. "Cost" is what it cost us; "Price"
			is cost plus 20%. Nothing is charged. AI features are shadow-metered: recorded only, never
			gated. Rows marked estimated had no token counts in the reply.
		</p>
		<nav class="months">
			<a href="?back={data.back + 1}">Previous month</a>
			{#if data.back > 0}<a href="?back={data.back - 1}">Next month</a>{/if}
		</nav>
	</header>

	<div class="card totals">
		<div><span class="muted">Our cost</span><strong>{data.totals.cost}</strong></div>
		<div><span class="muted">At cost plus 20%</span><strong>{data.totals.price}</strong></div>
	</div>

	{#if data.servers.length === 0}
		<p class="card muted">No metered use this month.</p>
	{:else}
		<div class="card">
			<h2>Per server</h2>
			<table>
				<thead
					><tr
						><th>Server</th><th>Uses</th><th>Cost</th><th>Price</th><th>Switch</th><th
							>Cap</th
						></tr
					></thead
				>
				<tbody>
					{#each data.servers as s (s.guildId)}
						<tr>
							<td>{bucketName(s.guildId)}</td>
							<td>{s.events}</td>
							<td>{s.cost}</td>
							<td>{s.price}</td>
							<td>{s.enabled ? 'on' : 'off'}</td>
							<td>{s.cap ?? 'default'}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>

		<div class="card">
			<h2>Per service</h2>
			<table>
				<thead
					><tr
						><th>Server</th><th>Service</th><th>Uses</th><th>Quantity</th><th>Cost</th
						><th>Price</th><th>Estimated</th></tr
					></thead
				>
				<tbody>
					{#each data.rows as r (r.guildId + r.kind + r.unit)}
						<tr>
							<td>{bucketName(r.guildId)}</td>
							<td>{r.kind}{r.gated ? '' : ' (shadow)'}</td>
							<td>{r.events}</td>
							<td>{r.quantity} {r.unit}</td>
							<td>{r.cost}</td>
							<td>{r.price}</td>
							<td>{r.estimatedEvents}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</section>

<style>
	.usage {
		display: flex;
		flex-direction: column;
		gap: var(--space-4, 1rem);
	}
	.muted {
		color: var(--color-text-muted);
	}
	.months {
		display: flex;
		gap: var(--space-3, 0.75rem);
	}
	.card {
		background: var(--color-background-alt);
		border: 1px solid var(--color-border);
		border-radius: 8px;
		padding: var(--space-4, 1rem);
		overflow-x: auto;
	}
	.totals {
		display: flex;
		gap: var(--space-8, 2rem);
	}
	.totals div {
		display: flex;
		flex-direction: column;
		gap: var(--space-1, 0.25rem);
	}
	table {
		width: 100%;
		border-collapse: collapse;
	}
	th,
	td {
		text-align: left;
		padding: var(--space-2, 0.5rem);
		border-bottom: 1px solid var(--color-border);
	}
</style>
