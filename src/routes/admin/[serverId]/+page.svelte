<script lang="ts">
	import { fetchRetry } from '$lib/fetch-retry.js';
	import { observancesAvailable } from '$lib/observances-access.js';
	import { readSaved, save } from '$lib/stats/local-cache.js';
	import { toast } from '$lib/toast.svelte.js';
	import { AreaChart, BarChart, ChartCard } from '$lib/components/charts';
	import { formatChartDate } from '$lib/timezone.js';
	import { getTranslator, getLocale } from '$lib/i18n.js';
	import {
		atLimit,
		buildAttention,
		buildChecklist,
		buildDestinationGroups,
		checklistDone,
		filterGroups,
	} from '$lib/dashboard-guide.js';

	const tr = getTranslator();
	const dateLocale = getLocale() === 'es' ? 'es-ES' : 'en-US';

	const { data, form } = $props();

	// The page load returns a fast "shell" (loadMeta.needsHotload) when the
	// in-memory dashboard cache is cold, instead of blocking navigation on
	// Discord API calls, stats aggregation, and a dozen D1 queries. We used to
	// backfill that with goto(url, { invalidateAll: true }), but that forces
	// every loader in the route tree (including the root layout's Discord
	// guild-list fetch) through SvelteKit's client-side data-merge machinery
	// just to refresh one page's stats — fetch the dedicated endpoint instead.
	let liveStats = $state(null);
	let statsServerId = $state(null);
	let statsLoading = $state(false);
	// A 401 here means the Discord session died while this page was open. The
	// shell defaults below would otherwise render a convincing all-zero dashboard,
	// so say what actually happened instead.
	let statsSessionExpired = $state(false);
	let statsFailed = $state(false);

	// The last numbers this browser saw, drawn while new ones are fetched.
	let saved = $state(null);
	const savedId = () => `${data.user?.id}:${data.serverId}:dashboard`;
	$effect(() => {
		const serverId = data.serverId;
		if (data.loadMeta?.source === 'cache') return;
		const found = readSaved(savedId());
		saved = found ? { serverId, data: found.data, at: found.savedAt } : null;
	});
	const savedData = $derived(
		data.loadMeta?.source !== 'cache' && saved?.serverId === data.serverId ? saved.data : null
	);

	$effect(() => {
		const serverId = data.serverId;
		if (!data.loadMeta?.needsHotload || statsServerId === serverId) {
			// Numbers that need no refresh carry no failure from another server.
			if (!data.loadMeta?.needsHotload) statsFailed = false;
			return;
		}

		statsLoading = true;
		statsFailed = false;
		const cacheId = savedId();
		fetchRetry(`/api/admin/${serverId}/dashboard-stats`)
			.then((res) => {
				if (res.status === 401) {
					statsSessionExpired = true;
				}
				if (!res.ok) throw new Error(`dashboard-stats request failed: ${res.status}`);
				return res.json();
			})
			.then((json) => {
				liveStats = json;
				statsServerId = serverId;
				save(cacheId, json);
			})
			.catch((err) => {
				console.error('[Dashboard] Failed to load live stats:', err);
				statsFailed = true;
				// Stop retrying automatically; fall back to the shell defaults below.
				statsServerId = serverId;
			})
			.finally(() => {
				statsLoading = false;
			});
	});

	// Merges the client-fetched stats (once loaded for the current server) over
	// the shell/cached defaults from the page load.
	const dashboard = $derived(
		liveStats && statsServerId === data.serverId
			? liveStats
			: (savedData ?? {
					basicStats: data.basicStats,
					memberGrowthChartData: data.memberGrowthChartData,
					voiceActivityChartData: data.voiceActivityChartData,
					featureCounts: data.featureCounts,
					planLimits: data.planLimits,
					localRunnerAssist: data.localRunnerAssist,
					aiAutopilotSummary: data.aiAutopilotSummary,
					settings: data.settings,
				})
	);

	// Placeholders only when there is nothing to draw.
	const isDashboardLoading = $derived(
		statsLoading && !savedData && data.loadMeta?.source !== 'cache'
	);

	// True once the numbers are real: live stats arrived, or the page load served them from the
	// cache. In a cold shell the counts are placeholder zeros, and nothing below may treat them
	// as fact.
	const statsReady = $derived(
		(liveStats !== null && statsServerId === data.serverId) ||
			data.loadMeta?.source === 'cache' ||
			savedData !== null
	);

	// What is on screen after a failed refresh: how old it is, or null if there is nothing.
	const oldNumbersFrom = $derived(
		data.loadMeta?.source === 'cache' ? data.loadMeta.updatedAt : savedData ? saved.at : null
	);

	// Fire a toast once per new form-action result (reference comparison, so a
	// plain non-$state holder is intentional — $state would loop the effect).
	let lastFormResult;
	$effect(() => {
		if (form && form !== lastFormResult && form.message) {
			lastFormResult = form;
			toast[form.success ? 'success' : 'error'](form.message);
		}
	});

	// Transform member growth data for the bar chart (joins vs leaves)
	const memberGrowthData = $derived(
		(dashboard.memberGrowthChartData || []).map((d) => ({
			date: d.date,
			label: formatChartDate(d.date, data.timezone),
			values: [
				{ label: tr('adash.joined'), value: d.joins || 0, color: '#22c55e' },
				{ label: tr('adash.left'), value: d.leaves || 0, color: '#ef4444' },
			],
		}))
	);

	// Transform voice activity data for the area chart (unique users per day)
	const voiceData = $derived(
		(dashboard.voiceActivityChartData || []).map((d) => ({
			date: d.date,
			value: d.uniqueUsers || 0,
			label: formatChartDate(d.date, data.timezone),
		}))
	);

	// Summary stats derived from chart data
	const memberJoins = $derived(
		memberGrowthData.reduce((sum, d) => sum + (d.values[0]?.value || 0), 0)
	);
	const memberLeaves = $derived(
		memberGrowthData.reduce((sum, d) => sum + (d.values[1]?.value || 0), 0)
	);
	const peakVoiceUsers = $derived(Math.max(...voiceData.map((d) => d.value), 0));
	const aiAutopilotSummary = $derived(
		dashboard.aiAutopilotSummary || {
			total: 0,
			pending: 0,
			running: 0,
			completed: 0,
			failed_terminal: 0,
			canceled: 0,
			latest: null,
		}
	);

	function formatAutopilotStatus(status) {
		switch (status) {
			case 'pending':
				return { label: tr('account.job.queued'), cls: 'badge-neutral' };
			case 'running':
				return { label: tr('account.job.running'), cls: 'badge-info' };
			case 'completed':
				return { label: tr('account.job.completed'), cls: 'badge-success' };
			case 'failed_terminal':
				return { label: tr('account.job.failed'), cls: 'badge-danger' };
			case 'canceled':
				return { label: tr('account.job.canceled'), cls: 'badge-warning' };
			default:
				return { label: status || tr('account.job.unknown'), cls: 'badge-neutral' };
		}
	}

	function truncateText(value, max = 140) {
		if (!value || typeof value !== 'string') return '';
		if (value.length <= max) return value;
		return `${value.slice(0, max - 1)}...`;
	}

	// ---- Guidance: what needs attention, what to set up, where to go ------------------------

	const guideInput = $derived({
		serverId: data.serverId,
		botInGuild: data.botInGuild,
		sessionExpired: statsSessionExpired,
		isFullAdmin: !!data.hasFullAdminAccess,
		commandSync: data.commandSync ?? null,
		featureCounts: statsReady ? (dashboard.featureCounts ?? null) : null,
		planLimits: statsReady ? (dashboard.planLimits ?? null) : null,
		loggingChannelId: statsReady ? (dashboard.settings?.loggingChannelId ?? null) : undefined,
		voiceCleanupChannels: data.voiceCleanupChannels ?? null,
	});

	const attention = $derived(buildAttention(guideInput));
	const urgent = $derived(attention.filter((i) => i.severity !== 'info'));
	const suggestions = $derived(attention.filter((i) => i.severity === 'info'));
	const checklist = $derived(buildChecklist(guideInput));
	const checklistComplete = $derived(
		checklist.length > 0 && checklistDone(checklist) === checklist.length
	);

	const groups = $derived(
		buildDestinationGroups({
			serverId: data.serverId,
			isFullAdmin: !!data.hasFullAdminAccess,
			isSuperAdmin: !!data.isSuperAdmin,
			observances: observancesAvailable(data.serverId),
			roleFeatures: data.roleFeatures,
		})
	);

	let query = $state('');
	const visibleGroups = $derived(
		filterGroups(
			groups,
			query,
			(id) => `${tr(`adash.links.${id}`)} ${tr(`adash.links.${id}Desc`)}`
		)
	);

	const syncState = $derived(
		data.commandSync?.lastError ? 'error' : data.commandSync?.syncedAt ? 'ok' : 'pending'
	);
	function syncedDate(value) {
		if (!value) return '';
		// D1 stores UTC as "YYYY-MM-DD HH:MM:SS".
		const date = new Date(String(value).replace(' ', 'T') + 'Z');
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(dateLocale);
	}

	function usageFor(kind) {
		const fc = statsReady ? dashboard.featureCounts?.[kind] : null;
		if (!fc) return null;
		const limit =
			kind === 'integrations'
				? null
				: (dashboard.planLimits?.[
						kind === 'commands' ? 'max_commands' : 'max_automations'
					] ?? null);
		return { fc, limit, capped: atLimit(fc.active, limit) };
	}
</script>

<svelte:head>
	<title>{tr('adash.metaTitle', { name: data.guild?.name || tr('adash.serverFallback') })}</title>
</svelte:head>

<div class="app-page admin-dashboard">
	{#if !data.isAdmin}
		<!-- Access Denied State -->
		<div class="access-denied-container">
			<div class="access-denied-card">
				<div class="access-denied-icon">🔒</div>
				<h1>{tr('adash.accessDenied')}</h1>
				<p>{tr('adash.accessDeniedBody')}</p>
				{#if data.user}
					<p class="hint">{tr('adash.accessDeniedHint')}</p>
					<a href="/api/auth/discord?flow=install" class="btn btn-primary btn-lg">
						<span class="btn-icon"
							><img src="/logo.webp" alt="" class="inline-logo" /></span
						>
						{tr('adash.addBotToServer')}
					</a>
				{:else}
					<a href="/login" class="btn btn-primary btn-lg">
						<span class="btn-icon">🔑</span>
						{tr('adash.loginWithDiscord')}
					</a>
				{/if}
			</div>
		</div>
	{:else}
		{#if statsFailed && !statsSessionExpired}
			<p class="refresh-failed" role="alert">
				{oldNumbersFrom
					? tr('adash.refreshFailedOld', {
							time: new Date(oldNumbersFrom).toLocaleString(dateLocale),
						})
					: tr('adash.refreshFailed')}
			</p>
		{/if}
		<!-- Identity and health -->
		<header class="dashboard-header">
			<div class="guild-header">
				{#if data.guild?.icon}
					<img
						src="https://cdn.discordapp.com/icons/{data.serverId}/{data.guild.icon}.png"
						alt="{data.guild?.name} icon"
						class="guild-icon"
					/>
				{:else}
					<div class="guild-icon-placeholder">
						{data.guild?.name?.charAt(0).toUpperCase() || '?'}
					</div>
				{/if}
				<div class="guild-text">
					<h1>{data.guild?.name || tr('adash.unknownServer')}</h1>
					<span class="guild-id">ID: {data.serverId}</span>
				</div>
			</div>
			<ul class="health" aria-label={tr('adash.attn.heading')}>
				<li class="pill {data.botInGuild ? 'pill-ok' : 'pill-bad'}">
					<span class="dot"></span>
					{data.botInGuild ? tr('adash.health.botIn') : tr('adash.health.botOut')}
				</li>
				{#if data.botInGuild}
					<li
						class="pill {syncState === 'ok'
							? 'pill-ok'
							: syncState === 'error'
								? 'pill-bad'
								: 'pill-wait'}"
						title={syncState === 'ok'
							? tr('adash.health.syncedAt', {
									date: syncedDate(data.commandSync?.syncedAt),
								})
							: undefined}
					>
						<span class="dot"></span>
						{syncState === 'ok'
							? tr('adash.health.synced')
							: syncState === 'error'
								? tr('adash.health.syncError')
								: tr('adash.health.syncing')}
					</li>
				{/if}
				{#if data.hasFullAdminAccess && statsReady && dashboard.settings?.loggingChannelName}
					<li class="pill">
						#{dashboard.settings.loggingChannelName ||
							dashboard.settings.loggingChannelId}
					</li>
				{/if}
			</ul>
		</header>

		<div class="overview">
			<!-- Needs attention -->
			<section class="attention" aria-labelledby="attn-h">
				<div class="section-head">
					<h2 id="attn-h">{tr('adash.attn.heading')}</h2>
					{#if urgent.length > 0}<span class="count">{urgent.length}</span>{/if}
				</div>
				{#if urgent.length > 0}
					<ul class="attn-list">
						{#each urgent as item (item.id)}
							<li class="attn-item sev-{item.severity}">
								<span class="attn-mark" aria-hidden="true"
									>{item.severity === 'critical' ? '!' : '•'}</span
								>
								<div class="attn-text">
									<strong>{tr(`adash.attn.${item.id}.title`)}</strong>
									<p>{tr(`adash.attn.${item.id}.body`)}</p>
								</div>
								{#if item.href}
									<a href={item.href} class="btn btn-primary btn-sm"
										>{tr(`adash.attn.${item.id}.cta`)}</a
									>
								{/if}
							</li>
						{/each}
					</ul>
				{:else if checklist.length === 0 || checklistComplete}
					<p class="all-clear">
						<span class="ok-mark" aria-hidden="true">✓</span>
						<span
							><strong>{tr('adash.attn.allGood')}.</strong>
							{tr('adash.attn.allGoodBody')}</span
						>
					</p>
				{/if}

				{#if checklist.length > 0 && !checklistComplete}
					<div class="checklist">
						<div class="checklist-head">
							<strong>{tr('adash.checklist.title')}</strong>
							<span class="muted"
								>{tr('adash.checklist.progress', {
									done: checklistDone(checklist),
									total: checklist.length,
								})}</span
							>
						</div>
						<div
							class="meter"
							role="progressbar"
							aria-valuemin="0"
							aria-valuemax={checklist.length}
							aria-valuenow={checklistDone(checklist)}
						>
							<span
								style="width: {(checklistDone(checklist) / checklist.length) *
									100}%"
							></span>
						</div>
						<ul class="steps">
							{#each checklist as step (step.id)}
								<li class:done={step.done}>
									<span class="check" aria-hidden="true"
										>{step.done ? '✓' : ''}</span
									>
									<a href={step.href}>{tr(`adash.checklist.${step.id}`)}</a>
								</li>
							{/each}
						</ul>
					</div>
				{/if}

				{#if suggestions.length > 0}
					<details class="suggestions">
						<summary>{tr('adash.attn.suggestions')} ({suggestions.length})</summary>
						<ul class="sugg-list">
							{#each suggestions as item (item.id)}
								<li>
									<div class="attn-text">
										<strong>{tr(`adash.attn.${item.id}.title`)}</strong>
										<p>{tr(`adash.attn.${item.id}.body`)}</p>
									</div>
									{#if item.href}
										<a href={item.href} class="btn btn-secondary btn-sm"
											>{tr(`adash.attn.${item.id}.cta`)}</a
										>
									{/if}
								</li>
							{/each}
						</ul>
					</details>
				{/if}
			</section>

			<!-- Live numbers -->
			{#if data.botInGuild}
				<section class="tiles" aria-label={tr('adash.statistics')}>
					{#each [{ k: 'members', v: dashboard.basicStats?.members, href: 'stats' }, { k: 'eventsToday', v: dashboard.basicStats?.eventsToday, href: 'logs' }, { k: 'commands', v: (dashboard.featureCounts?.commands?.active ?? 0) + (dashboard.featureCounts?.commands?.builtInActive ?? 0), href: 'commands', sub: dashboard.featureCounts?.commands ? tr( 'adash.tiles.commandsSplit', { custom: dashboard.featureCounts.commands.active, builtIn: dashboard.featureCounts.commands.builtInActive ?? 0 } ) : '' }, { k: 'automations', v: dashboard.featureCounts?.automations?.active, href: 'automations' }] as tile (tile.k)}
						<a class="tile" href="/admin/{data.serverId}/{tile.href}">
							{#if isDashboardLoading || (!statsReady && tile.v === undefined)}
								<span class="skeleton tile-skel"></span>
							{:else}
								<span class="tile-value">{(tile.v ?? 0).toLocaleString()}</span>
							{/if}
							<span class="tile-label">{tr(`adash.tiles.${tile.k}`)}</span>
							{#if tile.sub}<span class="tile-sub">{tile.sub}</span>{/if}
						</a>
					{/each}
				</section>
			{/if}
		</div>

		<!-- Destinations -->
		<section class="destinations" aria-labelledby="dest-h">
			<div class="section-head">
				<h2 id="dest-h">{tr('adash.destinations')}</h2>
				<div class="search">
					<input
						type="search"
						bind:value={query}
						placeholder={tr('adash.search.placeholder')}
						aria-label={tr('adash.search.label')}
						autocomplete="off"
					/>
					{#if query}
						<button
							type="button"
							class="clear"
							aria-label={tr('adash.search.clear')}
							onclick={() => (query = '')}>×</button
						>
					{/if}
				</div>
			</div>

			<div class="groups">
				{#each visibleGroups as group (group.id)}
					<div class="group">
						<h3>{tr(`adash.group.${group.id}`)}</h3>
						{#if !query}<p class="group-desc">
								{tr(`adash.group.${group.id}Desc`)}
							</p>{/if}
						<div class="links-grid">
							{#each group.items as item (item.id)}
								{@const usage = item.usage ? usageFor(item.usage) : null}
								<a
									href={item.href}
									class="link-card"
									class:locked={item.locked}
									aria-disabled={item.locked || undefined}
									onclick={(event) => {
										if (item.locked) event.preventDefault();
									}}
								>
									<span class="link-icon">
										{#if item.id === 'ai'}<img
												src="/logo.webp"
												alt=""
												class="inline-logo"
											/>{:else if item.iconHtml}<!-- eslint-disable-next-line svelte/no-at-html-tags -- item.iconHtml is a trusted constant from dashboard-guide.ts -->
											{@html item.iconHtml}{:else}{item.icon}{/if}
									</span>
									<span class="link-info">
										<span class="link-title"
											>{tr(`adash.links.${item.id}`)}</span
										>
										<span class="link-desc"
											>{tr(`adash.links.${item.id}Desc`)}</span
										>
										{#if usage}
											<span class="link-usage" class:at-limit={usage.capped}>
												<span class="usage-count"
													>{usage.fc.active}{usage.limit !== null
														? `/${usage.limit}`
														: ''}</span
												>
												{tr(
													'adash.usage.active'
												)}{#if usage.fc.inactive > 0}<span
														class="usage-inactive"
													>
														{tr(
															item.usage === 'integrations'
																? 'adash.usage.available'
																: 'adash.usage.disabled',
															{ count: usage.fc.inactive }
														)}</span
													>{/if}
											</span>
										{/if}
										{#if item.id === 'ai' && item.locked}
											<span class="link-usage"
												>{tr('adash.superadminPreview')}</span
											>
										{/if}
									</span>
									<span class="link-arrow" aria-hidden="true">→</span>
									{#if item.comingSoon}
										<span class="coming-soon-badge">{tr('cmd.comingSoon')}</span
										>
									{/if}
								</a>
							{/each}
						</div>
					</div>
				{:else}
					<p class="empty">{tr('adash.search.none', { query })}</p>
				{/each}
			</div>
		</section>

		{#if data.botInGuild && dashboard.localRunnerAssist?.enabled}
			<section class="ai-autopilot-section">
				<div class="ai-autopilot-header">
					<h2>
						<span class="section-icon">🤖</span>
						{tr('adash.aiAutopilot')}
					</h2>
					<a href="/account/ai-jobs" class="btn btn-secondary btn-sm"
						>{tr('adash.openAllAiJobs')}</a
					>
				</div>

				<div class="ai-autopilot-grid">
					<div class="ai-stat-card">
						<span class="ai-stat-value">{aiAutopilotSummary.total}</span>
						<span class="ai-stat-label">{tr('adash.total')}</span>
					</div>
					<div class="ai-stat-card">
						<span class="ai-stat-value"
							>{aiAutopilotSummary.pending + aiAutopilotSummary.running}</span
						>
						<span class="ai-stat-label">{tr('adash.active')}</span>
					</div>
					<div class="ai-stat-card success">
						<span class="ai-stat-value">{aiAutopilotSummary.completed}</span>
						<span class="ai-stat-label">{tr('adash.completed')}</span>
					</div>
					<div class="ai-stat-card danger">
						<span class="ai-stat-value">{aiAutopilotSummary.failed_terminal}</span>
						<span class="ai-stat-label">{tr('adash.failed')}</span>
					</div>
				</div>

				{#if aiAutopilotSummary.latest}
					{@const latestStatus = formatAutopilotStatus(aiAutopilotSummary.latest.status)}
					<div class="ai-latest-job">
						<div class="ai-latest-main">
							<div class="ai-latest-top">
								<strong>{tr('account.autopilot.latestJob')}</strong>
								<span class="status-badge {latestStatus.cls}"
									>{latestStatus.label}</span
								>
							</div>
							<div class="ai-latest-meta mono">
								{aiAutopilotSummary.latest.correlationId}
							</div>
							<div class="ai-latest-meta">
								{truncateText(aiAutopilotSummary.latest.requestText, 180)}
							</div>
							<div class="ai-latest-meta">
								{tr('account.autopilot.attempts', {
									count: aiAutopilotSummary.latest.attemptCount,
									max: aiAutopilotSummary.latest.maxAttempts,
									date: new Date(
										aiAutopilotSummary.latest.updatedAt
									).toLocaleString(dateLocale),
								})}
							</div>
						</div>
						<div class="ai-latest-actions">
							<a
								class="btn btn-outline btn-sm"
								href={`/api/ai/jobs/${aiAutopilotSummary.latest.id}`}
								target="_blank"
								rel="noreferrer">{tr('account.autopilot.timelineJson')}</a
							>
						</div>
					</div>
				{:else}
					<p class="ai-empty">{tr('adash.noAiJobs')}</p>
				{/if}
			</section>
		{/if}

		{#if data.botInGuild}
			<!-- Statistics Overview -->
			<section class="stats-section">
				<div class="stats-header">
					<h2>
						<span class="section-icon">📈</span>
						{tr('adash.statistics')}
					</h2>
					<a href="/admin/{data.serverId}/stats" class="btn btn-secondary btn-sm">
						{tr('adash.viewAllStats')}
					</a>
				</div>

				<!-- Charts grid -->
				<div class="charts-grid">
					<ChartCard
						title={tr('adash.memberGrowth')}
						subtitle={tr('adash.last30days')}
						icon="👥"
						loading={isDashboardLoading}
						stats={[
							{
								value: dashboard.basicStats?.members?.toLocaleString() ?? '—',
								label: tr('adash.members'),
							},
							{
								value: `+${memberJoins}`,
								label: tr('adash.joined'),
								color: '#22c55e',
							},
							{
								value: `-${memberLeaves}`,
								label: tr('adash.left'),
								color: '#ef4444',
							},
							{
								value:
									(memberJoins - memberLeaves >= 0 ? '+' : '') +
									(memberJoins - memberLeaves),
								label: tr('adash.net'),
								color: memberJoins - memberLeaves >= 0 ? '#22c55e' : '#ef4444',
							},
						]}
					>
						<BarChart
							data={memberGrowthData}
							title={tr('adash.memberGrowth')}
							loading={isDashboardLoading}
							emptyMessage={tr('adash.noMemberData')}
						/>
					</ChartCard>

					<ChartCard
						title={tr('adash.voiceActivity')}
						subtitle={tr('adash.last30days')}
						icon="🎙️"
						loading={isDashboardLoading}
						stats={[{ value: peakVoiceUsers, label: tr('adash.peakVoiceUsers') }]}
					>
						<AreaChart
							data={voiceData}
							color="#22c55e"
							gradientId="dashVoice"
							title={tr('adash.uniqueVoiceUsers')}
							loading={isDashboardLoading}
							emptyMessage={tr('adash.noVoiceData')}
							showPoints={false}
						/>
					</ChartCard>
				</div>
			</section>
		{/if}
	{/if}
</div>

<style>
	.admin-dashboard {
		min-height: 100vh;
	}

	/* What needs attention and the live numbers share a row on a wide screen. */
	.overview {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(36rem, 100%), 1fr));
		gap: var(--space-4);
		align-items: stretch;
		margin-bottom: var(--space-6);
	}

	/* The four destination groups sit two to a row on a wide screen. */
	.groups {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(40rem, 100%), 1fr));
		column-gap: var(--space-6);
		align-items: start;
	}

	h2,
	h3 {
		color: var(--color-text);
	}

	.muted {
		color: var(--color-text-muted);
		font-size: 0.8rem;
	}

	/* Access Denied */
	.access-denied-container {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 60vh;
		padding: 2rem;
	}

	.access-denied-card {
		text-align: center;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 2rem;
		max-width: 400px;
		width: 100%;
	}

	@media (min-width: 640px) {
		.access-denied-card {
			padding: 3rem;
		}
	}

	.access-denied-icon {
		font-size: 4rem;
		margin-bottom: 1.5rem;
	}

	.access-denied-card h1 {
		font-size: 1.5rem;
		margin: 0 0 1rem;
		color: var(--color-text);
	}

	.access-denied-card p {
		color: var(--color-text-muted);
		margin: 0 0 1rem;
	}

	.access-denied-card .hint {
		font-size: 0.875rem;
		margin-bottom: 1.5rem;
	}

	/* Header */
	.dashboard-header {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		margin-bottom: 1.25rem;
	}

	@media (min-width: 900px) {
		.dashboard-header {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
			margin-bottom: 1.5rem;
		}
	}

	.guild-header {
		display: flex;
		align-items: center;
		gap: 1rem;
		min-width: 0;
	}

	.guild-icon,
	.guild-icon-placeholder {
		width: 52px;
		height: 52px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	.guild-icon {
		object-fit: cover;
	}

	.guild-icon-placeholder {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 1.5rem;
		font-weight: 600;
	}

	.guild-text {
		min-width: 0;
	}

	.guild-text h1 {
		font-size: 1.5rem;
		font-weight: 700;
		margin: 0;
		color: var(--color-text);
		overflow-wrap: anywhere;
	}

	@media (min-width: 640px) {
		.guild-text h1 {
			font-size: 1.9rem;
		}
	}

	.guild-id {
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}

	.health {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.pill {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.25rem 0.75rem;
		font-size: 0.78rem;
		font-weight: 500;
		border-radius: var(--radius-full);
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		color: var(--color-text-secondary);
	}

	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-text-muted);
	}

	.pill-ok .dot {
		background: var(--color-success);
	}
	.pill-bad {
		border-color: var(--color-danger);
	}
	.pill-bad .dot {
		background: var(--color-danger);
	}
	.pill-wait .dot {
		background: var(--color-warning);
	}

	/* Section heads */
	.section-head {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		margin-bottom: 0.75rem;
	}

	.section-head h2 {
		font-size: 1.1rem;
		font-weight: 600;
		margin: 0;
	}

	.count {
		min-width: 1.4rem;
		text-align: center;
		padding: 0.0625rem 0.5rem;
		font-size: 0.75rem;
		font-weight: 700;
		border-radius: var(--radius-full);
		background: var(--color-danger);
		color: var(--color-fixed-text-bright);
	}

	/* Needs attention */
	.attention {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		min-width: 0;
	}

	.attn-list,
	.sugg-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.attn-item {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		padding: 0.75rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		border-left-width: 4px;
		background: var(--color-surface-elevated);
	}

	.attn-item.sev-critical {
		border-left-color: var(--color-danger);
		background: var(--color-danger-soft);
	}

	.attn-item.sev-warning {
		border-left-color: var(--color-warning);
		background: var(--color-warning-soft);
	}

	.attn-mark {
		width: 1.4rem;
		height: 1.4rem;
		border-radius: 50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-weight: 800;
		font-size: 0.85rem;
		flex-shrink: 0;
		color: var(--color-fixed-text-bright);
		background: var(--color-warning);
	}

	.sev-critical .attn-mark {
		background: var(--color-danger);
	}

	.attn-text {
		flex: 1 1 14rem;
		min-width: 0;
	}

	.attn-text strong {
		color: var(--color-text);
		font-size: 0.92rem;
	}

	.attn-text p {
		margin: 0.125rem 0 0;
		font-size: 0.82rem;
		color: var(--color-text-muted);
	}

	.all-clear {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0;
		font-size: 0.9rem;
		color: var(--color-text-secondary);
	}

	.ok-mark {
		width: 1.4rem;
		height: 1.4rem;
		border-radius: 50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-size: 0.8rem;
		background: var(--color-success-soft);
		color: var(--color-success-text);
		flex-shrink: 0;
	}

	.checklist {
		margin-top: 1rem;
		padding-top: 1rem;
		border-top: 1px solid var(--color-border-light);
	}

	.checklist-head {
		display: flex;
		justify-content: space-between;
		gap: 0.5rem;
		align-items: baseline;
		color: var(--color-text);
	}

	.meter {
		height: 6px;
		margin: 0.5rem 0 0.75rem;
		background: var(--color-surface-active);
		border-radius: var(--radius-full);
		overflow: hidden;
	}

	.meter span {
		display: block;
		height: 100%;
		background: var(--color-primary);
		border-radius: var(--radius-full);
		transition: width 0.3s ease;
	}

	.steps {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 0.5rem;
	}

	@media (min-width: 720px) {
		.steps {
			grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
		}
	}

	.steps li {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.88rem;
	}

	.steps a {
		color: var(--color-text);
		text-decoration: none;
	}

	.steps a:hover {
		color: var(--color-primary);
		text-decoration: underline;
	}

	.steps .done a {
		color: var(--color-text-muted);
		text-decoration: line-through;
	}

	.check {
		width: 1.15rem;
		height: 1.15rem;
		border-radius: 50%;
		border: 2px solid var(--color-border-strong);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-size: 0.7rem;
		flex-shrink: 0;
		color: var(--color-fixed-text-bright);
	}

	.done .check {
		background: var(--color-success);
		border-color: var(--color-success);
	}

	.suggestions {
		margin-top: 1rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-border-light);
	}

	.suggestions summary {
		cursor: pointer;
		font-size: 0.88rem;
		font-weight: 600;
		color: var(--color-text-secondary);
		padding: 0.25rem 0;
	}

	.sugg-list {
		margin-top: 0.5rem;
	}

	.sugg-list li {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		padding: 0.5rem 0.75rem;
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
	}

	/* Tiles */
	.tiles {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.5rem;
		min-width: 0;
	}

	@media (min-width: 720px) {
		.tiles {
			grid-template-columns: repeat(4, minmax(0, 1fr));
		}
	}

	.tile {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
		padding: 0.75rem 1rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		color: inherit;
		transition: border-color var(--transition-fast);
	}

	.tile:hover {
		border-color: var(--color-primary);
	}

	.tile-value {
		font-size: 1.5rem;
		font-weight: 700;
		line-height: 1.2;
		color: var(--color-text);
	}

	.tile-sub {
		font-size: 0.72rem;
		color: var(--color-text-muted);
	}

	.tile-label {
		font-size: 0.74rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-text-muted);
	}

	.skeleton {
		display: block;
		border-radius: var(--radius-sm);
		background: var(--color-surface-active);
		animation: pulse 1.4s ease-in-out infinite;
	}

	.tile-skel {
		height: 1.5rem;
		width: 3.5rem;
	}

	@keyframes pulse {
		0%,
		100% {
			opacity: 0.5;
		}
		50% {
			opacity: 1;
		}
	}

	/* Destinations */
	.destinations {
		margin-bottom: 1.5rem;
	}

	.search {
		position: relative;
		margin-left: auto;
		flex: 1 1 14rem;
		max-width: 22rem;
	}

	.search input {
		width: 100%;
		box-sizing: border-box;
		padding: 0.5rem 2rem 0.5rem 0.75rem;
		font-size: 0.9rem;
		color: var(--color-text);
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.search input:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: 1px;
	}

	.clear {
		position: absolute;
		right: 0.3rem;
		top: 50%;
		transform: translateY(-50%);
		width: 1.6rem;
		height: 1.6rem;
		border: 0;
		border-radius: 50%;
		background: transparent;
		color: var(--color-text-muted);
		font-size: 1.1rem;
		cursor: pointer;
	}

	.group {
		margin-bottom: 1.25rem;
	}

	.group h3 {
		margin: 0;
		font-size: 0.8rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--color-text-secondary);
	}

	.group-desc {
		margin: 0.125rem 0 0.5rem;
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}

	.group h3:not(:has(+ .group-desc)) {
		margin-bottom: 0.5rem;
	}

	.links-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(17rem, 100%), 1fr));
		gap: 0.5rem;
	}

	.link-card {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		position: relative;
		padding: 0.75rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		color: inherit;
		min-height: 3.25rem;
		transition:
			transform var(--transition-fast),
			box-shadow var(--transition-fast),
			border-color var(--transition-fast);
	}

	.link-card:hover,
	.link-card:focus-visible {
		transform: translateY(-1px);
		box-shadow: var(--shadow-md);
		border-color: var(--color-primary);
	}

	.link-card.locked {
		opacity: 0.7;
		cursor: not-allowed;
	}

	.link-card.locked:hover {
		transform: none;
		box-shadow: none;
		border-color: var(--color-border);
	}

	.link-icon {
		font-size: 1.15rem;
		width: 2.25rem;
		height: 2.25rem;
		display: flex;
		align-items: center;
		justify-content: center;
		background: var(--color-primary-soft);
		border-radius: var(--radius-sm);
		flex-shrink: 0;
	}

	.link-info {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.link-title {
		font-weight: 600;
		font-size: 0.9rem;
		color: var(--color-text);
	}

	.link-desc {
		font-size: 0.78rem;
		line-height: 1.35;
		color: var(--color-text-muted);
	}

	.link-usage {
		font-size: 0.72rem;
		color: var(--color-text-muted);
		margin-top: 0.125rem;
	}

	.usage-count {
		font-weight: 600;
		color: var(--color-primary);
	}

	.at-limit .usage-count {
		color: var(--color-warning-text);
	}

	.usage-inactive {
		opacity: 0.8;
	}

	.link-arrow {
		color: var(--color-text-muted);
		transition:
			transform var(--transition-fast),
			color var(--transition-fast);
	}

	.link-card:hover .link-arrow {
		transform: translateX(3px);
		color: var(--color-primary);
	}

	.locked:hover .link-arrow {
		transform: none;
		color: var(--color-text-muted);
	}

	.coming-soon-badge {
		position: absolute;
		top: 0.4rem;
		right: 0.5rem;
		font-size: 0.6rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		padding: 0.125rem 0.5rem;
		border-radius: 999px;
		background: var(--color-warning-soft);
		border: 1px solid var(--color-warning);
		color: var(--color-warning-text);
		pointer-events: none;
	}

	.empty {
		padding: 1.5rem;
		text-align: center;
		color: var(--color-text-muted);
		background: var(--color-surface);
		border: 1px dashed var(--color-border);
		border-radius: var(--radius-md);
	}

	.inline-logo {
		height: 1.2em;
		width: auto;
		vertical-align: middle;
		border-radius: 4px;
	}

	.section-icon {
		font-size: 1rem;
	}

	/* AI autopilot */
	.ai-autopilot-section {
		margin-top: 1.5rem;
	}

	.ai-autopilot-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	.ai-autopilot-header h2 {
		font-size: 1.1rem;
		font-weight: 600;
		margin: 0;
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.ai-autopilot-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.5rem;
	}

	@media (min-width: 960px) {
		.ai-autopilot-grid {
			grid-template-columns: repeat(4, minmax(0, 1fr));
		}
	}

	.ai-stat-card {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.75rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.ai-stat-card.success {
		border-color: rgba(34, 197, 94, 0.35);
	}

	.ai-stat-card.danger {
		border-color: rgba(239, 68, 68, 0.35);
	}

	.ai-stat-value {
		font-size: 1.15rem;
		font-weight: 700;
		color: var(--color-text);
	}

	.ai-stat-label {
		font-size: 0.74rem;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		color: var(--color-text-muted);
	}

	.ai-latest-job {
		margin-top: 0.75rem;
		padding: 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.ai-latest-top {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.ai-latest-meta {
		font-size: 0.78rem;
		color: var(--color-text-muted);
		line-height: 1.35;
		margin-top: 0.25rem;
		overflow-wrap: anywhere;
	}

	.ai-empty {
		margin: 0.75rem 0 0;
		font-size: 0.82rem;
		color: var(--color-text-muted);
	}

	/* Statistics */
	.stats-section {
		margin-top: 1.5rem;
	}

	.stats-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 1rem;
	}

	.stats-header h2 {
		font-size: 1.1rem;
		font-weight: 600;
		margin: 0;
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.charts-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 1rem;
	}

	@media (min-width: 1024px) {
		.charts-grid {
			grid-template-columns: 1fr 1fr;
		}
	}

	.refresh-failed {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: var(--space-3) var(--space-4);
		color: var(--color-text-secondary);
	}
</style>
