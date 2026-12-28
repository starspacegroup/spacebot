<script lang="ts">
	import { failureKind, repeatsChannelWarning } from '$lib/automation/failure-reason.js';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { goto, invalidateAll } from '$app/navigation';
	import { toast } from '$lib/toast.svelte.js';
	import { getDiscordEventTypeMeta } from '$lib/discord/event-metadata.js';
	import { memberAvatar } from '$lib/members/avatar-action.js';
	import MemberName from '$lib/components/MemberName.svelte';
	import { formatChartDate, formatDate as tzFormatDate, parseUTCDate } from '$lib/timezone.js';
	import { fetchChannelsWithCache, fetchRolesWithCache } from '$lib/discord/cache.js';
	import { getTranslator } from '$lib/i18n.js';
	import {
		BOT_COMMAND_FILTER_KEYS,
		nameLookup,
		normalizeStoredFilters,
		normalizeTriggers,
		parseStoredActions,
		relativeTime,
		summarize,
	} from '$lib/automation/editor.js';

	let { data, form } = $props();
	const tr = getTranslator();

	let showLogs = $state(page.url.searchParams.has('logs'));
	let processingId = $state(null);
	let expandedLogId = $state(null);

	function toggleLogExpand(logId) {
		expandedLogId = expandedLogId === logId ? null : logId;
	}

	// Format JSON data for display, filtering out noisy internal fields
	function formatLogData(data) {
		if (!data) return null;
		// Clone to avoid mutating original
		const cleaned = { ...data };
		return cleaned;
	}

	// Format trigger data for a cleaner display
	function formatTriggerSummary(triggerData) {
		if (!triggerData) return [];
		const items = [];
		if (triggerData.actor_name)
			items.push({ label: 'Actor', value: triggerData.actor_name, id: triggerData.actor_id });
		if (triggerData.channel_name)
			items.push({
				label: 'Channel',
				value: `#${triggerData.channel_name}`,
				id: triggerData.channel_id,
			});
		if (triggerData.target_name)
			items.push({
				label: 'Target',
				value: triggerData.target_name,
				id: triggerData.target_id,
			});
		if (triggerData.event_type) {
			const eventMeta = getDiscordEventTypeMeta(triggerData.event_type);
			items.push({ label: 'Event', value: `${eventMeta.icon} ${eventMeta.description}` });
		}
		return items;
	}

	// Get human-readable action name
	function getActionDisplayName(actionType) {
		const info = data.actionTypes[actionType];
		return info ? `${info.icon} ${info.name}` : actionType;
	}

	// Summarize action config for display
	function formatActionConfig(config) {
		if (!config || Object.keys(config).length === 0) return null;
		const displayPairs = [];
		for (const [key, value] of Object.entries(config)) {
			if (value === null || value === undefined || value === '') continue;
			// Clean up the key name
			const label = key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
			const displayValue = typeof value === 'object' ? JSON.stringify(value) : String(value);
			// Truncate long values
			displayPairs.push({
				label,
				value: displayValue.length > 80 ? displayValue.slice(0, 77) + '...' : displayValue,
			});
		}
		return displayPairs.length > 0 ? displayPairs : null;
	}

	// Get parent data for guild info
	const selectedGuildId = $derived(data.selectedGuildId);

	// Check for success messages from redirects
	const successMessage = $derived(() => {
		const url = page.url;
		if (url.searchParams.has('created')) return 'Automation created successfully!';
		if (url.searchParams.has('updated')) return 'Automation updated successfully!';
		if (url.searchParams.has('deleted')) return 'Automation deleted successfully!';
		return null;
	});

	// Show a toast for redirect success params, then clear them to prevent re-triggering.
	//
	// `handledSuccessUrl` is a plain variable (NOT $state) on purpose: this effect
	// reads page.url (via successMessage) and writes it (via goto). goto is async,
	// so without a guard the effect re-enters while `?created=true` is still on the
	// URL, fires goto again, and recurses until Svelte aborts with
	// effect_update_depth_exceeded — which hangs/crashes the tab. Keying the guard
	// on href means a genuinely new redirect still toasts.
	let handledSuccessUrl = '';
	$effect(() => {
		const href = page.url.href;
		const msg = successMessage();
		if (!msg || handledSuccessUrl === href) return;

		handledSuccessUrl = href;
		toast.success(msg);
		const url = new URL(page.url.href);
		url.searchParams.delete('created');
		url.searchParams.delete('updated');
		url.searchParams.delete('deleted');
		// Keep any other params (pagination/filters) instead of dropping them.
		goto(url.pathname + url.search, {
			replace: true,
			reset: false,
		});
	});

	// Fire a toast once per new form action result
	let lastFormResult;
	$effect(() => {
		if (form && form !== lastFormResult && (form.message || form.error)) {
			lastFormResult = form;
			toast[form.success ? 'success' : 'error'](form.message || form.error);
		}
	});

	// Names for the plain-words summaries (channels and roles are fetched once).
	let sharedChannels = $state<any>(null);
	let sharedRoles = $state<any>(null);
	$effect(() => {
		const id = data.selectedGuildId;
		if (!id || data.automations.length === 0) return;
		fetchChannelsWithCache(id)
			.then((c) => (sharedChannels = c))
			.catch(() => (sharedChannels = []));
		fetchRolesWithCache(id)
			.then((r) => (sharedRoles = r))
			.catch(() => (sharedRoles = []));
	});

	let query = $state('');
	const now = new Date();
	const names = $derived(nameLookup(sharedChannels, sharedRoles));

	function summaryFor(automation) {
		const filters = normalizeStoredFilters(automation.trigger_filters, data.filterTypes);
		const bot = {
			bot: filters.target_bot_id,
			command: filters.command_name,
			result: filters.command_result,
		};
		for (const k of BOT_COMMAND_FILTER_KEYS) delete filters[k];
		return summarize(
			{
				name: automation.name,
				triggers: normalizeTriggers(
					automation.trigger_events?.length
						? automation.trigger_events
						: automation.trigger_event
				),
				filters,
				actions: parseStoredActions(automation, data.actionTypes),
				bot,
			},
			{
				eventTypes: data.eventTypes,
				actionTypes: data.actionTypes,
				filterTypes: data.filterTypes,
			},
			names,
			tr
		);
	}

	const cards = $derived(
		data.automations.map((automation) => ({
			automation,
			summary: summaryFor(automation),
			run: data.lastRuns?.[automation.id] ?? null,
		}))
	);

	const visibleAutomations = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q) return cards;
		return cards.filter(
			({ automation, summary }) =>
				automation.name?.toLowerCase().includes(q) ||
				automation.description?.toLowerCase().includes(q) ||
				summary.sentence.toLowerCase().includes(q)
		);
	});

	// Format relative time
	function formatRelativeTime(dateString) {
		if (!dateString) return 'Never';
		const date = parseUTCDate(dateString);
		if (!date) return dateString;
		const now = new Date();
		const diffMs = now.getTime() - date.getTime();
		const diffSecs = Math.floor(diffMs / 1000);
		const diffMins = Math.floor(diffSecs / 60);
		const diffHours = Math.floor(diffMins / 60);
		const diffDays = Math.floor(diffHours / 24);

		if (diffSecs < 60) return 'just now';
		if (diffMins < 60) return `${diffMins}m ago`;
		if (diffHours < 24) return `${diffHours}h ago`;
		if (diffDays < 7) return `${diffDays}d ago`;

		return formatChartDate(dateString, data.timezone);
	}
</script>

<svelte:head>
	<title>{tr('automations.list.title')} | SpaceBot Admin</title>
</svelte:head>

<div class="automations-page">
	<a href="/admin/{selectedGuildId}" class="back-link">← {tr('automations.list.backDashboard')}</a
	>

	<header class="page-header">
		<div class="header-content">
			<h1>
				<span class="header-icon">⚡</span>
				{tr('automations.list.title')}
			</h1>
			<p class="header-subtitle">{tr('automations.list.subtitle')}</p>
		</div>
		<div class="header-actions">
			<button class="btn btn-secondary" onclick={() => (showLogs = !showLogs)}>
				<span>📋</span>
				{showLogs ? tr('automations.list.hideLogs') : tr('automations.list.viewLogs')}
			</button>
			<a href="/admin/{selectedGuildId}/automations/templates" class="btn btn-secondary">
				{tr('automations.list.templates')}
			</a>
			<a href="/admin/{selectedGuildId}/automations/new" class="btn btn-primary">
				<span>➕</span>
				{tr('automations.list.create')}
			</a>
		</div>
	</header>

	{#if showLogs}
		<section class="logs-section card">
			<h2>Recent Execution Logs</h2>
			{#if data.recentLogs.length === 0}
				<p class="empty-state">No automation logs yet</p>
			{:else}
				<div class="logs-list">
					{#each data.recentLogs as log}
						<div class="log-item {log.success ? 'log-success' : 'log-error'}">
							<button
								class="log-row"
								onclick={() => toggleLogExpand(log.id)}
								title="Click to expand details"
							>
								<div class="log-status">
									{log.success ? '✓' : '✕'}
								</div>
								<div class="log-info">
									<span class="log-name"
										>{log.automation_name ||
											`Automation #${log.automation_id}`}</span
									>
									<span class="log-event">{log.trigger_event}</span>
								</div>
								<div class="log-time">{formatRelativeTime(log.created_at)}</div>
								<div class="log-expand-icon">
									{expandedLogId === log.id ? '▼' : '▶'}
								</div>
							</button>
							{#if log.error_message}
								<div class="log-error-msg">{log.error_message}</div>
							{/if}
							{#if expandedLogId === log.id}
								<div class="log-details">
									<div class="log-meta-row">
										{#if log.execution_time_ms}
											<span class="log-meta-item"
												>⏱️ {log.execution_time_ms}ms</span
											>
										{/if}
										{#if log.created_at}
											<span class="log-meta-item"
												>📅 {tzFormatDate(
													log.created_at,
													data.timezone
												)}</span
											>
										{/if}
									</div>

									{#if log.trigger_data}
										{@const summary = formatTriggerSummary(log.trigger_data)}
										{#if summary.length > 0}
											<div class="log-trigger-summary">
												<span class="log-detail-label">Trigger</span>
												<div class="trigger-summary-items">
													{#each summary as item}
														<span class="trigger-summary-item">
															<span class="trigger-summary-key"
																>{item.label}:</span
															>
															<span class="trigger-summary-val">
																{#if item.label === 'Actor' && item.id}
																	<img
																		use:memberAvatar={{
																			serverId:
																				selectedGuildId,
																			id: item.id,
																			avatar: log.trigger_data
																				?.actor_avatar,
																			discriminator:
																				log.trigger_data
																					?.actor_discriminator,
																			size: 18,
																		}}
																		alt="{item.value}'s avatar"
																		class="trigger-actor-avatar"
																	/>
																{/if}
																{#if item.label === 'Actor' && item.id}
																	<MemberName
																		serverId={selectedGuildId}
																		id={item.id}
																		name={item.value}
																		avatar={log.trigger_data
																			?.actor_avatar}
																		discriminator={log
																			.trigger_data
																			?.actor_discriminator}
																	/>
																{:else}
																	{item.value}
																{/if}
															</span>
														</span>
													{/each}
												</div>
											</div>
										{/if}
									{/if}

									<!-- Actions breakdown -->
									{#if log.action_result && Array.isArray(log.action_result)}
										<div class="log-actions-section">
											<span class="log-detail-label"
												>Actions ({log.action_result.length})</span
											>
											<div class="log-actions-list">
												{#each log.action_result as action, i}
													<div
														class="log-action-item {action.success
															? 'action-success'
															: 'action-error'}"
													>
														<div class="log-action-header">
															<span class="action-status-dot"
																>{action.success ? '✓' : '✕'}</span
															>
															<span class="action-type-label"
																>{getActionDisplayName(
																	action.actionType
																)}</span
															>
															<span class="action-index"
																>#{i + 1}</span
															>
														</div>
														{#if action.actionConfig}
															{@const configPairs =
																formatActionConfig(
																	action.actionConfig
																)}
															{#if configPairs}
																<div class="action-config">
																	{#each configPairs as pair}
																		<div
																			class="action-config-pair"
																		>
																			<span class="config-key"
																				>{pair.label}</span
																			>
																			<span class="config-val"
																				>{pair.value}</span
																			>
																		</div>
																	{/each}
																</div>
															{/if}
														{/if}
														{#if action.error}
															<div class="action-error-msg">
																❌ {action.error}
															</div>
														{/if}
														{#if action.result}
															<div class="action-result-data">
																<pre
																	class="action-result-json">{JSON.stringify(
																		action.result,
																		null,
																		2
																	)}</pre>
															</div>
														{/if}
													</div>
												{/each}
											</div>
										</div>
									{:else if log.action_result}
										<!-- Fallback for legacy non-array action_result -->
										<div class="log-detail-section">
											<span class="log-detail-label">Action Result</span>
											<pre class="log-detail-json">{JSON.stringify(
													log.action_result,
													null,
													2
												)}</pre>
										</div>
									{/if}

									{#if log.trigger_data}
										<details class="log-raw-details">
											<summary class="log-raw-summary"
												>Raw Trigger Data</summary
											>
											<pre class="log-detail-json">{JSON.stringify(
													formatLogData(log.trigger_data),
													null,
													2
												)}</pre>
										</details>
									{/if}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		</section>
	{/if}

	<!-- Automations List -->
	<section class="automations-list">
		{#if data.automations.length === 0 && !data.filters.enabled && !data.filters.eventType}
			<div class="empty-state-card">
				<div class="empty-icon">🤖</div>
				<h2>{tr('automations.list.emptyTitle')}</h2>
				<p>{tr('automations.list.emptyBody')}</p>
				<div class="empty-ctas">
					<a
						href="/admin/{selectedGuildId}/automations/templates"
						class="btn btn-primary btn-lg"
					>
						{tr('automations.list.fromTemplate')}
					</a>
					<a
						href="/admin/{selectedGuildId}/automations/new"
						class="btn btn-secondary btn-lg"
					>
						{tr('automations.list.createFirst')}
					</a>
				</div>
			</div>
		{:else}
			<div class="toolbar">
				<input
					type="search"
					class="search"
					bind:value={query}
					placeholder={tr('automations.list.search')}
					aria-label={tr('automations.list.search')}
				/>
				<div class="seg" role="group" aria-label={tr('automations.list.filter')}>
					<a href="?" class:active={!data.filters.enabled}>
						{tr('automations.list.all')}
						<span>{data.counts?.total ?? data.total}</span>
					</a>
					<a href="?enabled=true" class:active={data.filters.enabled === 'true'}>
						{tr('automations.on')}
						<span>{data.counts?.enabled ?? ''}</span>
					</a>
					<a href="?enabled=false" class:active={data.filters.enabled === 'false'}>
						{tr('automations.off')}
						<span>{data.counts ? data.counts.total - data.counts.enabled : ''}</span>
					</a>
				</div>
			</div>

			{#if visibleAutomations.length === 0}
				<div class="empty-state-card slim">
					<p>{tr('automations.list.noMatches')}</p>
				</div>
			{/if}

			<ul class="automation-grid">
				{#each visibleAutomations as { automation, summary, run } (automation.id)}
					{@const editHref = `/admin/${selectedGuildId}/automations/${automation.public_id || automation.id}`}
					<li class="automation-card" class:disabled={!automation.enabled}>
						<div class="card-top">
							<a class="automation-name" href={editHref}>{automation.name}</a>
							<form
								method="POST"
								action="?/toggle"
								use:enhance={() => {
									processingId = automation.id;
									return async ({ result }) => {
										processingId = null;
										if (result.type === 'success') {
											await invalidateAll();
										} else if (result.type === 'failure') {
											form = result.data as any;
										}
									};
								}}
							>
								<input
									type="hidden"
									name="id"
									value={automation.public_id || automation.id}
								/>
								<input type="hidden" name="guild_id" value={selectedGuildId} />
								<input type="hidden" name="enabled" value={!automation.enabled} />
								<button
									type="submit"
									class="switch {automation.enabled ? 'on' : ''}"
									role="switch"
									aria-checked={automation.enabled}
									aria-label="{automation.name}: {automation.enabled
										? tr('automations.on')
										: tr('automations.off')}"
									title={automation.enabled
										? tr('automations.list.turnOff')
										: tr('automations.list.turnOn')}
									disabled={processingId === automation.id}
								>
									<span class="toggle-track"
										><span class="toggle-thumb"></span></span
									>
									<span class="switch-label"
										>{automation.enabled
											? tr('automations.on')
											: tr('automations.off')}</span
									>
								</button>
							</form>
						</div>

						{#if automation.description}
							<p class="automation-description">{automation.description}</p>
						{/if}

						<p class="sentence" class:incomplete={summary.incomplete}>
							{summary.sentence}
						</p>

						{#if data.missingChannels?.[automation.id]}
							<p class="run-problem" role="alert">
								{tr('automations.list.channelGone')}
							</p>
						{/if}

						<div class="card-foot">
							<div class="run-status">
								{#if run}
									<span class="badge {run.success ? 'ok' : 'bad'}">
										{run.success
											? tr('automations.list.lastOk')
											: tr('automations.list.lastFailed')}
									</span>
									<span class="when"
										>{relativeTime(run.created_at, now, tr) ??
											run.created_at}</span
									>
								{:else if automation.last_triggered_at}
									<span class="when"
										>{tr('automations.lastRun', {
											when:
												relativeTime(
													automation.last_triggered_at,
													now,
													tr
												) ?? '',
										})}</span
									>
								{:else}
									<span class="when">{tr('automations.neverRun')}</span>
								{/if}
								<span class="when" title={tr('automations.list.timesRun')}>
									· {tr('automations.timesRun', {
										count: automation.trigger_count || 0,
									})}
								</span>
							</div>
							<div class="automation-actions">
								<a href={editHref} class="btn btn-sm btn-secondary"
									>{tr('automations.list.edit')}</a
								>
								<form
									method="POST"
									action="?/delete"
									use:enhance={() => {
										processingId = automation.id;
										return async ({ result }) => {
											processingId = null;
											if (result.type === 'success') {
												await invalidateAll();
											} else if (result.type === 'failure') {
												form = result.data as any;
											}
										};
									}}
									onsubmit={(e) => {
										if (
											!confirm(
												tr('automations.list.confirmDelete', {
													name: automation.name,
												})
											)
										)
											e.preventDefault();
									}}
								>
									<input
										type="hidden"
										name="id"
										value={automation.public_id || automation.id}
									/>
									<input type="hidden" name="guild_id" value={selectedGuildId} />
									<button
										type="submit"
										class="btn btn-sm btn-danger-outline"
										disabled={processingId === automation.id}
									>
										{tr('automations.delete')}
									</button>
								</form>
							</div>
						</div>
						{#if run && !run.success && run.error_message && !repeatsChannelWarning(run.error_message, !!data.missingChannels?.[automation.id])}
							{@const kind = failureKind(run.error_message)}
							<p class="run-error">
								{run.error_message}{#if kind && !data.missingChannels?.[automation.id]}.
									{tr(`automations.failure.${kind}`)}{/if}
							</p>
						{/if}
					</li>
				{/each}
			</ul>

			<!-- Pagination -->
			{#if data.pagination.totalPages > 1}
				<div class="pagination">
					{#if data.pagination.hasPrev}
						<a href="?page={data.pagination.page - 1}" class="btn btn-secondary"
							>← {tr('automations.list.prev')}</a
						>
					{/if}
					<span class="pagination-info">
						{tr('automations.list.page', {
							page: data.pagination.page,
							total: data.pagination.totalPages,
						})}
					</span>
					{#if data.pagination.hasNext}
						<a href="?page={data.pagination.page + 1}" class="btn btn-secondary"
							>{tr('automations.list.next')} →</a
						>
					{/if}
				</div>
			{/if}
		{/if}
	</section>
</div>

<style>
	.automations-page {
		width: 100%;
		margin: 0 auto;
		padding: 1rem;
	}

	@media (min-width: 640px) {
		.automations-page {
			padding: 1.5rem;
		}
	}

	@media (min-width: 1024px) {
		.automations-page {
			padding: 2rem 3rem;
		}
	}

	@media (min-width: 1536px) {
		.automations-page {
			padding: 2rem 4rem;
		}
	}

	.back-link {
		display: inline-block;
		color: var(--text-muted);
		text-decoration: none;
		font-size: 0.875rem;
		margin-bottom: 1rem;
		transition: color 0.2s;
	}

	.back-link:hover {
		color: var(--text-primary, #fff);
	}

	.page-header {
		display: flex;
		flex-direction: column;
		margin-bottom: 1.5rem;
		gap: 1rem;
	}

	@media (min-width: 640px) {
		.page-header {
			flex-direction: row;
			justify-content: space-between;
			align-items: flex-start;
			margin-bottom: 2rem;
		}
	}

	.header-content h1 {
		font-size: 1.5rem;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0;
	}

	@media (min-width: 640px) {
		.header-content h1 {
			font-size: 2rem;
		}
	}

	.header-icon {
		font-size: 1.5rem;
	}

	.header-subtitle {
		color: var(--text-muted);
		margin: 0.25rem 0 0;
	}

	.header-actions {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		width: 100%;
	}

	.header-actions .btn {
		white-space: normal;
		text-align: center;
		justify-content: center;
	}

	@media (min-width: 480px) {
		.header-actions {
			flex-direction: row;
		}

		.header-actions .btn {
			flex: 1;
		}
	}

	@media (min-width: 640px) {
		.header-actions {
			width: auto;
		}

		.header-actions .btn {
			flex: initial;
			white-space: nowrap;
		}
	}

	/* Cards */
	.card {
		background: var(--bg-secondary, #2f3136);
		border-radius: 12px;
		padding: 1.5rem;
		margin-bottom: 1.5rem;
	}

	/* Empty State */
	.empty-state-card {
		text-align: center;
		padding: 3rem 1.25rem;
		background: var(--color-surface);
		border-radius: var(--radius-xl);
		border: 2px dashed var(--color-border-strong);
	}

	.empty-state-card.slim {
		padding: 1.25rem;
		margin-bottom: 1rem;
	}

	.empty-icon {
		font-size: 3.5rem;
		margin-bottom: 0.75rem;
	}

	.empty-state-card h2 {
		margin: 0 0 0.5rem;
		font-size: 1.4rem;
	}

	.empty-state-card p {
		color: var(--text-muted);
		margin: 0 auto 1.25rem;
		max-width: 32rem;
	}

	.empty-state-card.slim p {
		margin: 0;
	}

	.empty-ctas {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		justify-content: center;
	}

	/* Toolbar */
	.toolbar {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		margin-bottom: 1rem;
	}

	@media (min-width: 640px) {
		.toolbar {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}

		.search {
			max-width: 22rem;
		}
	}

	.search {
		width: 100%;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text);
		font-size: 1rem;
	}

	.seg {
		display: inline-flex;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
		align-self: flex-start;
	}

	.seg a {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		font-size: 0.85rem;
		color: var(--color-text-secondary);
		text-decoration: none;
		background: var(--color-surface);
	}

	.seg a + a {
		border-left: 1px solid var(--color-border);
	}

	.seg a span {
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}

	.seg a.active {
		background: var(--color-primary-soft);
		color: var(--color-text);
		font-weight: 600;
	}

	/* Automation cards */
	.automation-grid {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: 1fr;
		gap: 1rem;
	}

	@media (min-width: 900px) {
		.automation-grid {
			grid-template-columns: 1fr 1fr;
		}
	}

	@media (min-width: 1500px) {
		.automation-grid {
			grid-template-columns: 1fr 1fr 1fr;
		}
	}

	.automation-card {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 1rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-left: 4px solid var(--color-success);
		border-radius: var(--radius-lg);
		min-width: 0;
	}

	.automation-card.disabled {
		border-left-color: var(--color-border-strong);
	}

	.automation-card.disabled .sentence {
		opacity: 0.65;
	}

	.card-top {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
	}

	.automation-name {
		font-size: 1.05rem;
		font-weight: 700;
		color: var(--color-text);
		text-decoration: none;
		overflow-wrap: anywhere;
	}

	.automation-name:hover {
		color: var(--color-primary);
	}

	.automation-description {
		margin: 0;
		font-size: 0.85rem;
		color: var(--text-muted);
	}

	.sentence {
		margin: 0;
		padding: 0.5rem 0.75rem;
		font-size: 0.92rem;
		line-height: 1.45;
		background: var(--color-background-alt);
		border-radius: var(--radius-md);
		overflow-wrap: anywhere;
	}

	.sentence.incomplete {
		border: 1px dashed var(--color-warning);
	}

	.switch {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		flex: none;
		background: none;
		border: none;
		padding: 0.125rem;
		color: var(--color-text-muted);
		font-size: 0.8rem;
		cursor: pointer;
	}

	.switch:disabled {
		opacity: 0.6;
	}

	.toggle-track {
		position: relative;
		width: 44px;
		height: 24px;
		border-radius: 12px;
		background: var(--color-border-strong);
		transition: background var(--transition-normal);
	}

	.toggle-thumb {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 20px;
		height: 20px;
		border-radius: 50%;
		background: white;
		transition: transform var(--transition-normal);
	}

	.switch.on .toggle-track {
		background: var(--color-success);
	}

	.switch.on .toggle-thumb {
		transform: translateX(20px);
	}

	.card-foot {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	@media (min-width: 480px) {
		.card-foot {
			flex-direction: row;
			align-items: center;
			justify-content: space-between;
		}
	}

	.run-status {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		font-size: 0.8rem;
	}

	.when {
		color: var(--color-text-muted);
	}

	.badge {
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-full);
		font-size: 0.72rem;
		font-weight: 600;
	}

	.badge.ok {
		background: var(--color-success-soft);
		color: var(--color-success);
	}

	.badge.bad {
		background: var(--color-danger-soft);
		color: var(--color-danger);
	}

	.run-error {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-danger);
		overflow-wrap: anywhere;
	}

	.automation-actions {
		display: flex;
		gap: 0.5rem;
	}

	.automation-actions form {
		display: contents;
	}

	/* Logs Section */
	.logs-section h2 {
		margin: 0 0 1rem;
		font-size: 1.25rem;
	}

	.logs-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.log-item {
		background: var(--bg-tertiary, #36393f);
		border-radius: 8px;
		overflow: hidden;
	}

	.log-row {
		display: grid;
		grid-template-columns: auto 1fr auto;
		gap: 0.5rem;
		padding: 0.75rem 0.75rem;
		align-items: center;
		width: 100%;
		background: none;
		border: none;
		color: inherit;
		font: inherit;
		cursor: pointer;
		text-align: left;
		transition: background 0.15s;
	}

	@media (min-width: 640px) {
		.log-row {
			grid-template-columns: auto 1fr auto auto;
			gap: 1rem;
			padding: 0.75rem 1rem;
		}
	}

	.log-row:hover {
		background: color-mix(in srgb, var(--bg-tertiary, #36393f) 80%, white 5%);
	}

	.log-status {
		width: 24px;
		height: 24px;
		border-radius: 50%;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.75rem;
		font-weight: bold;
	}

	.log-success .log-status {
		background: var(--color-success);
		color: #1b1730;
	}

	.log-error .log-status {
		background: var(--color-danger);
		color: #1b1730;
	}

	.log-info {
		display: flex;
		flex-direction: column;
	}

	.log-name {
		font-weight: 500;
	}

	.log-event {
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	.log-time {
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	.log-error-msg {
		font-size: 0.75rem;
		color: var(--color-danger);
		padding: 0.5rem 1rem 0.75rem;
		border-top: 1px solid var(--border-color, #40444b);
	}

	.log-expand-icon {
		font-size: 0.625rem;
		color: var(--text-muted);
		transition: transform 0.15s;
		display: none;
	}

	@media (min-width: 640px) {
		.log-expand-icon {
			display: block;
		}
	}

	.log-details {
		padding: 0.75rem 1rem 1rem;
		border-top: 1px solid var(--border-color, #40444b);
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.log-detail-label {
		font-size: 0.7rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.5px;
		color: var(--text-muted);
	}

	.log-detail-section {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.log-detail-json {
		background: var(--bg-primary, #202225);
		border-radius: 6px;
		padding: 0.75rem;
		font-size: 0.7rem;
		font-family: 'Cascadia Code', 'Fira Code', 'JetBrains Mono', monospace;
		overflow-x: auto;
		white-space: pre-wrap;
		word-break: break-word;
		margin: 0;
		max-height: 300px;
		overflow-y: auto;
		color: var(--text-secondary, #dcddde);
	}

	/* Log meta row */
	.log-meta-row {
		display: flex;
		gap: 1rem;
		flex-wrap: wrap;
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	.log-meta-item {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	/* Trigger summary */
	.log-trigger-summary {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.trigger-summary-items {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.trigger-summary-item {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.25rem 0.5rem;
		background: var(--bg-primary, #202225);
		border-radius: 4px;
		font-size: 0.75rem;
	}

	.trigger-summary-key {
		color: var(--text-muted);
		font-weight: 600;
	}

	.trigger-summary-val {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		color: var(--text-secondary, #dcddde);
	}

	.trigger-actor-avatar {
		width: 16px;
		height: 16px;
		border-radius: 50%;
		object-fit: cover;
		flex-shrink: 0;
	}

	/* Actions breakdown */
	.log-actions-section {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.log-actions-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.log-action-item {
		background: var(--bg-primary, #202225);
		border-radius: 8px;
		padding: 0.75rem 0.75rem;
		border-left: 3px solid var(--text-muted);
	}

	.log-action-item.action-success {
		border-left-color: var(--color-success, #43b581);
	}

	.log-action-item.action-error {
		border-left-color: var(--color-danger, #f04747);
	}

	.log-action-header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.8rem;
		font-weight: 600;
	}

	.action-status-dot {
		width: 18px;
		height: 18px;
		border-radius: 50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-size: 0.6rem;
		font-weight: bold;
		flex-shrink: 0;
	}

	.action-success .action-status-dot {
		background: var(--color-success, #43b581);
		color: white;
	}

	.action-error .action-status-dot {
		background: var(--color-danger, #f04747);
		color: white;
	}

	.action-type-label {
		flex: 1;
	}

	.action-index {
		font-size: 0.65rem;
		color: var(--text-muted);
		font-weight: 400;
	}

	.action-config {
		margin-top: 0.5rem;
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.75rem;
		padding-left: calc(18px + 0.5rem);
	}

	.action-config-pair {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.7rem;
	}

	.config-key {
		color: var(--text-muted);
	}

	.config-val {
		color: var(--text-secondary, #dcddde);
		font-family: 'Cascadia Code', 'Fira Code', 'JetBrains Mono', monospace;
		font-size: 0.65rem;
	}

	.action-error-msg {
		margin-top: 0.5rem;
		padding-left: calc(18px + 0.5rem);
		font-size: 0.75rem;
		color: var(--color-danger, #f04747);
	}

	.action-result-data {
		margin-top: 0.5rem;
		padding-left: calc(18px + 0.5rem);
	}

	.action-result-json {
		background: color-mix(
			in srgb,
			var(--bg-primary, #202225) 80%,
			var(--color-success, #43b581) 8%
		);
		border-radius: 4px;
		padding: 0.5rem 0.5rem;
		font-size: 0.65rem;
		font-family: 'Cascadia Code', 'Fira Code', 'JetBrains Mono', monospace;
		overflow-x: auto;
		white-space: pre-wrap;
		word-break: break-word;
		margin: 0;
		max-height: 150px;
		overflow-y: auto;
		color: var(--text-secondary, #dcddde);
	}

	/* Raw trigger data collapsible */
	.log-raw-details {
		margin-top: 0.25rem;
	}

	.log-raw-summary {
		font-size: 0.7rem;
		color: var(--text-muted);
		cursor: pointer;
		user-select: none;
		padding: 0.25rem 0;
	}

	.log-raw-summary:hover {
		color: var(--text-secondary, #dcddde);
	}

	/* Pagination */
	.pagination {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 1rem;
		margin-top: 2rem;
	}

	.pagination-info {
		color: var(--text-muted);
		font-size: 0.875rem;
	}

	.empty-state {
		text-align: center;
		color: var(--text-muted);
		padding: 2rem;
	}

	/* Log details responsive */
	.log-details {
		padding: 0.75rem 0.75rem 0.75rem;
	}

	@media (min-width: 640px) {
		.log-details {
			padding: 0.75rem 1rem 1rem;
		}
	}

	.action-config {
		padding-left: 0;
	}

	@media (min-width: 640px) {
		.action-config {
			padding-left: calc(18px + 0.5rem);
		}
	}

	.action-result-data {
		padding-left: 0;
	}

	@media (min-width: 640px) {
		.action-result-data {
			padding-left: calc(18px + 0.5rem);
		}
	}

	.action-error-msg {
		padding-left: 0;
	}

	@media (min-width: 640px) {
		.action-error-msg {
			padding-left: calc(18px + 0.5rem);
		}
	}

	.run-problem {
		margin: 0;
		font-size: 0.8125rem;
		line-height: 1.4;
		color: var(--color-danger);
		white-space: normal;
		overflow-wrap: anywhere;
	}
</style>
