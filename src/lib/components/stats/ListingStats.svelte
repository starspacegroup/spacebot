<script lang="ts">
	import { readSaved, save } from '$lib/stats/local-cache.js';
	import { fetchRetry } from '$lib/fetch-retry.js';
	import { AreaChart, ChartCard } from '$lib/components/charts';
	/** The server's listing in the public server browser. Loads its own data. */

	const { serverId, period, userId }: { serverId: string; period: string; userId?: string } =
		$props();

	let data = $state<any>(null);
	let loading = $state(true);
	let failed = $state(false);
	/** Set when the numbers on screen are saved ones that could not be updated. */
	let oldFrom = $state<number | null>(null);

	$effect(() => {
		const controller = new AbortController();
		// "listing2": saved answers from before clicks had a start date must not be drawn.
		const cacheId = `${userId}:${serverId}:listing2:${period}`;
		const found = readSaved(cacheId);
		data = found?.data ?? null;
		loading = !found;
		failed = false;
		oldFrom = null;
		fetchRetry(`/api/admin/${serverId}/listing-stats?period=${encodeURIComponent(period)}`, {
			signal: controller.signal,
		})
			.then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
			.then((body) => {
				data = body;
				loading = false;
				save(cacheId, body);
			})
			.catch((err) => {
				if (err?.name === 'AbortError') return;
				failed = !found;
				oldFrom = found?.savedAt ?? null;
				loading = false;
			});
		return () => controller.abort();
	});

	const tiles = $derived(
		data
			? [
					{
						label: 'Card views',
						value: data.totals.impressions,
						note: 'On a list page that loaded',
					},
					{
						label: 'Page views',
						value: data.totals.views,
						note: 'Your listing page opened',
					},
					{
						label: 'Join clicks',
						value: data.totals.clicks,
						note: 'Join followed from SpaceBot, not people',
					},
					{
						label: 'Joined',
						value: data.counting || data.totals.joined ? data.totals.joined : null,
						note:
							data.counting && data.countedSince
								? `Through the invite, since ${data.countedSince}`
								: 'Came in through the invite',
					},
				]
			: []
	);
	const charts = [
		{ key: 'impressions', title: 'Card views', color: '#EB459E' },
		{ key: 'views', title: 'Page views', color: '#FEE75C' },
		{ key: 'clicks', title: 'Join clicks', color: '#5865F2' },
		{ key: 'joined', title: 'Joined', color: '#57F287' },
	];
	// Days are UTC; noon keeps the date the same in every time zone.
	// A day with no reliable count has no point, which is not the same as zero clicks.
	const points = (key: string) =>
		(data?.series ?? [])
			.filter((d: any) => key !== 'clicks' || !(d.date < data.clicksFrom))
			.map((d: any) => ({ date: `${d.date}T12:00:00Z`, value: d[key] }));
</script>

{#if loading}
	<p class="note">Loading…</p>
{:else if failed}
	<p class="note" role="alert">The server browser numbers could not be loaded.</p>
{:else}
	{#if oldFrom}
		<p class="note" role="alert">
			These numbers could not be updated. They are from {new Date(oldFrom).toLocaleString()}.
		</p>
	{/if}
	{#if !data.listed}
		<div class="callout">
			<p>This server is not in the server browser, so people cannot find it there.</p>
			<a href="/admin/{serverId}/listing">Add it to the server browser</a>
		</div>
	{:else if !data.live}
		<div class="callout">
			<p>This server is listed, but the server browser does not show it now.</p>
			<a href="/admin/{serverId}/listing">Open the listing page</a>
		</div>
	{:else if !data.counting}
		<div class="callout">
			<p>
				Joins are not being counted. They are counted only for an invite SpaceBot made and
				your listing uses.
			</p>
			<a href="/admin/{serverId}/listing">Open the listing page</a>
		</div>
	{/if}

	<div class="tiles">
		{#each tiles as tile (tile.label)}
			<div class="tile">
				<strong>{tile.value === null ? '—' : tile.value.toLocaleString()}</strong>
				<span>{tile.label}</span>
				<small>{tile.note}</small>
			</div>
		{/each}
	</div>

	<div class="charts">
		{#each charts as chart (chart.key)}
			<ChartCard title={chart.title}>
				<AreaChart
					data={points(chart.key)}
					color={chart.color}
					gradientId="listing-{chart.key}"
					emptyMessage="Nothing counted yet"
				/>
			</ChartCard>
		{/each}
	</div>

	{#if data.live}
		<p class="note">
			Your card in the browser list has its own Join button, so people can click Join without
			opening your page.
		</p>
	{/if}

	<p class="note">
		Days are UTC. {#if data.counting && data.countedSince}Joins are counted from {data.countedSince},
			and a new one can take 15 minutes to show.{/if}
	</p>
	{#if data.clicksFrom && data.series?.[0]?.date < data.clicksFrom}
		<p class="note">
			Join clicks are counted from {data.clicksFrom}. Earlier counts included automatic
			requests, so they are not shown.
		</p>
	{/if}
{/if}

<style>
	.note {
		color: var(--color-text-secondary);
	}
	.callout {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		border: 1px solid var(--color-primary);
		border-radius: var(--radius-lg);
		padding: var(--space-4);
		margin-bottom: var(--space-4);
	}
	.callout p {
		margin: 0;
	}
	.charts {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(28rem, 100%), 1fr));
		gap: var(--space-3);
		margin-bottom: var(--space-4);
	}
	.tiles {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
		gap: var(--space-3);
		margin-bottom: var(--space-4);
	}
	.tile {
		display: flex;
		flex-direction: column;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: var(--color-surface);
		padding: var(--space-4);
	}
	.tile strong {
		font-size: 1.75rem;
	}
	.tile small {
		color: var(--color-text-secondary);
	}
</style>
