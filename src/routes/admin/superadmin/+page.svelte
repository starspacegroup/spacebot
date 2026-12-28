<script lang="ts">
	import { onMount } from 'svelte';
	import Switch from '$lib/components/Switch.svelte';
	import { formatDate as tzFormatDate } from '$lib/timezone.js';

	const { data } = $props();

	// Track if data has been loaded (not just default empty values)
	// Data is considered loaded when we have an explicit response from the server
	const isLoaded = $derived(data?.isSuperAdmin === true);

	// Defensive defaults for data properties
	const guilds = $derived(data?.guilds ?? []);
	const summary = $derived(
		data?.summary ?? { totalGuilds: 0, totalMembers: 0, totalChannels: 0 }
	);
	const globalStats = $derived(
		data?.globalStats ?? {
			totalAutomations: 0,
			activeAutomations: 0,
			totalCommands: 0,
			totalEventLogs: 0,
			totalWebhooks: 0,
			recentActivityByGuild: [],
		}
	);
	const botApp = $derived(data?.botApp ?? null);
	let cronJobs = $state([]);
	let cronJobHistory = $state([]);

	// Client-side pagination for the Recent Executions table
	const HISTORY_PAGE_SIZE = 10;
	let historyPage = $state(1);
	const totalHistoryPages = $derived(
		Math.max(1, Math.ceil(cronJobHistory.length / HISTORY_PAGE_SIZE))
	);
	const paginatedHistory = $derived(
		cronJobHistory.slice((historyPage - 1) * HISTORY_PAGE_SIZE, historyPage * HISTORY_PAGE_SIZE)
	);

	// Keep the current page in range when the history list shrinks (e.g. on refresh)
	$effect(() => {
		if (historyPage > totalHistoryPages) historyPage = totalHistoryPages;
	});
	const builtInCommands = $derived(data?.builtInCommands ?? []);
	const responseTypes: Record<string, any> = $derived(data?.responseTypes ?? {});
	let dmAlerts = $state({});
	let dmAlertSaving = $state(null);
	let dmAlertError = $state(null);
	const dmAlertCategories = $derived(data?.dmAlertCategories ?? []);
	const dmAlertGroups = $derived(
		[...new Set(dmAlertCategories.map((c) => c.group))].map((group) => ({
			group,
			items: dmAlertCategories.filter((c) => c.group === group),
		}))
	);

	// Message purge (server-wide delete sweep) settings
	let purgeMaxBatches = $state(33);
	let purgeCheckpointContinue = $state(false);
	let purgeSaving = $state(false);
	let purgeError = $state(null);
	let purgeSaved = $state(false);

	// State for running cron jobs
	const runningJobs = $state({});
	const jobResults = $state({});
	let cronRefreshInFlight = false;

	$effect(() => {
		cronJobs = data?.cronJobs ?? [];
		cronJobHistory = data?.cronJobHistory ?? [];
		dmAlerts = { ...(data?.dmAlerts ?? {}) };
		purgeMaxBatches = data?.messagePurgeSettings?.maxBatches ?? 33;
		purgeCheckpointContinue = data?.messagePurgeSettings?.checkpointContinue === true;
	});

	// Built-in commands state
	let showNewCommandForm = $state(false);
	let editingCommand = $state(null);
	let commandSaving = $state(false);
	let commandError = $state(null);
	let commandSuccess = $state(null);
	let newCommand = $state({
		name: '',
		description: '',
		response_type: 'message',
		response_content: '',
		response_embed: null,
		ephemeral: false,
		enabled: true,
	});

	// Format large numbers with commas
	function formatNumber(num) {
		return new Intl.NumberFormat().format(num || 0);
	}

	// Format date
	function formatDate(dateStr) {
		if (!dateStr) return 'Never';
		return tzFormatDate(dateStr, null);
	}

	// Format duration in ms to human readable
	function formatDuration(ms) {
		if (!ms) return '—';
		if (ms < 1000) return `${ms}ms`;
		if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
		return `${(ms / 60000).toFixed(1)}m`;
	}

	async function parseJsonResponse(response, fallbackMessage) {
		const contentType = (response.headers.get('content-type') || '').toLowerCase();
		const isJson = contentType.includes('application/json');

		if (!isJson) {
			const body = await response.text();
			const preview = body.replace(/\s+/g, ' ').trim().slice(0, 120);
			const redirectSuffix = response.redirected ? ` after redirect to ${response.url}` : '';
			const previewSuffix = preview ? ` Response starts with: ${preview}` : '';
			throw new Error(
				`${fallbackMessage}: expected JSON but received ${contentType || 'unknown content'} (${response.status})${redirectSuffix}.${previewSuffix}`
			);
		}

		let result;
		try {
			result = await response.json();
		} catch {
			throw new Error(`${fallbackMessage}: invalid JSON response (${response.status})`);
		}

		if (!response.ok) {
			throw new Error(result?.error || `${fallbackMessage} (${response.status})`);
		}

		return result;
	}

	async function refreshCronData() {
		if (cronRefreshInFlight) return;

		cronRefreshInFlight = true;

		try {
			const response = await fetch('/api/cron');
			if (!response.ok) return;

			const result = await response.json();
			const existingJobNames = new Set((data?.cronJobs ?? []).map((job) => job.name));
			const nextJobs = result.jobs ?? [];

			cronJobs = existingJobNames.size
				? nextJobs.filter((job) => existingJobNames.has(job.name))
				: nextJobs;
			cronJobHistory = result.history ?? [];
		} catch {
			// Keep the last known UI state if refresh fails.
		} finally {
			cronRefreshInFlight = false;
		}
	}

	async function setDmAlert(category, enabled) {
		dmAlertSaving = category;
		dmAlertError = null;
		const previous = dmAlerts[category];
		dmAlerts[category] = enabled;

		try {
			const response = await fetch('/api/superadmin/settings/dm-alerts', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ category, enabled }),
			});
			const result = await parseJsonResponse(response, 'Failed to update DM alert');
			dmAlerts = { ...result.alerts };
		} catch (error) {
			dmAlerts[category] = previous;
			dmAlertError = error.message;
		} finally {
			dmAlertSaving = null;
		}
	}

	async function saveMessagePurgeSettings() {
		purgeSaving = true;
		purgeError = null;
		purgeSaved = false;

		try {
			const response = await fetch('/api/superadmin/settings/message-purge', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					maxBatches: purgeMaxBatches,
					checkpointContinue: purgeCheckpointContinue,
				}),
			});
			const result = await parseJsonResponse(response, 'Failed to update purge settings');

			purgeMaxBatches = result.maxBatches ?? purgeMaxBatches;
			purgeCheckpointContinue = result.checkpointContinue === true;
			purgeSaved = true;
		} catch (error) {
			purgeError = error.message;
		} finally {
			purgeSaving = false;
		}
	}

	onMount(() => {
		// A backgrounded tab left open all day was polling this dashboard every
		// 15s forever; each refresh is a fan-out of queries nobody is looking at.
		const isVisible = () => document.visibilityState === 'visible';

		const intervalId = window.setInterval(() => {
			if (!isVisible()) return;

			const hasRunningHistory = cronJobHistory.some((entry) => entry.status === 'running');
			const hasRunningRequest = Object.values(runningJobs).some(Boolean);

			if (hasRunningHistory || hasRunningRequest) {
				void refreshCronData();
			}
		}, 3000);

		const backgroundIntervalId = window.setInterval(() => {
			if (!isVisible()) return;
			void refreshCronData();
		}, 15000);

		// Catch up immediately when the tab comes back to the foreground.
		const onVisibilityChange = () => {
			if (isVisible()) void refreshCronData();
		};
		document.addEventListener('visibilitychange', onVisibilityChange);

		if (cronJobHistory.some((entry) => entry.status === 'running')) {
			void refreshCronData();
		}

		return () => {
			window.clearInterval(intervalId);
			window.clearInterval(backgroundIntervalId);
			document.removeEventListener('visibilitychange', onVisibilityChange);
		};
	});

	// Run a cron job manually
	async function runCronJob(jobName, dangerous = false) {
		// Show confirmation for dangerous jobs
		if (dangerous) {
			const confirmed = confirm(
				'⚠️ This will delete all aggregated statistics and rebuild them from scratch.\n\nThis may take several minutes for large servers.\n\nAre you sure you want to continue?'
			);
			if (!confirmed) return;
		}

		runningJobs[jobName] = true;
		jobResults[jobName] = null;

		try {
			const response = await fetch('/api/cron', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ jobName }),
			});

			const result = await response.json();

			if (response.ok) {
				jobResults[jobName] = { success: true, ...result };
			} else {
				jobResults[jobName] = { success: false, error: result.error || 'Unknown error' };
			}
		} catch (error) {
			jobResults[jobName] = { success: false, error: error.message };
		} finally {
			runningJobs[jobName] = false;
			await refreshCronData();
		}
	}

	async function forceCancelJob(jobId, jobName) {
		const confirmed = confirm(
			`Force-cancel the stuck "${jobName}" job?\n\nThis will mark it as failed so you can re-run it.`
		);
		if (!confirmed) return;

		try {
			const response = await fetch('/api/cron', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ jobId }),
			});

			if (response.ok) {
				await refreshCronData();
			} else {
				const result = await response.json();
				alert(`Failed to cancel job: ${result.error}`);
			}
		} catch (error) {
			alert(`Error: ${error.message}`);
		}
	}

	// Reset new command form
	function resetNewCommandForm() {
		newCommand = {
			name: '',
			description: '',
			response_type: 'message',
			response_content: '',
			response_embed: null,
			ephemeral: false,
			enabled: true,
		};
		showNewCommandForm = false;
		commandError = null;
	}

	// Start editing a built-in command
	function startEditing(command) {
		editingCommand = {
			...command,
			response_embed: command.response_embed
				? JSON.parse(JSON.stringify(command.response_embed))
				: null,
		};
		commandError = null;
	}

	// Cancel editing
	function cancelEditing() {
		editingCommand = null;
		commandError = null;
	}

	// Create a new built-in command
	async function createCommand() {
		commandSaving = true;
		commandError = null;
		commandSuccess = null;

		try {
			const response = await fetch('/api/commands/built-in', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(newCommand),
			});

			const result = await response.json();

			if (response.ok) {
				commandSuccess = `Command /${newCommand.name} created!`;
				resetNewCommandForm();
				// Reload page data
				const { invalidateAll } = await import('$app/navigation');
				await invalidateAll();
			} else {
				commandError = result.error || 'Failed to create command';
			}
		} catch (error) {
			commandError = error.message;
		} finally {
			commandSaving = false;
		}
	}

	// Save edited built-in command
	async function saveCommand() {
		if (!editingCommand) return;
		commandSaving = true;
		commandError = null;
		commandSuccess = null;

		try {
			const response = await fetch(`/api/commands/built-in/${editingCommand.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					name: editingCommand.name,
					description: editingCommand.description,
					response_type: editingCommand.response_type,
					response_content: editingCommand.response_content,
					response_embed: editingCommand.response_embed,
					ephemeral: editingCommand.ephemeral,
					enabled: editingCommand.enabled,
				}),
			});

			const result = await response.json();

			if (response.ok) {
				commandSuccess = `Command /${editingCommand.name} updated!`;
				editingCommand = null;
				const { invalidateAll } = await import('$app/navigation');
				await invalidateAll();
			} else {
				commandError = result.error || 'Failed to update command';
			}
		} catch (error) {
			commandError = error.message;
		} finally {
			commandSaving = false;
		}
	}

	// Toggle a built-in command enabled/disabled
	async function toggleCommand(command) {
		commandError = null;
		commandSuccess = null;

		try {
			const response = await fetch(`/api/commands/built-in/${command.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enabled: !command.enabled }),
			});

			const result = await response.json();

			if (response.ok) {
				commandSuccess = `/${command.name} ${command.enabled ? 'disabled' : 'enabled'}`;
				const { invalidateAll } = await import('$app/navigation');
				await invalidateAll();
			} else {
				commandError = result.error || 'Failed to toggle command';
			}
		} catch (error) {
			commandError = error.message;
		}
	}

	// Delete a built-in command
	async function deleteCommand(command) {
		if (
			!confirm(
				`Are you sure you want to delete the /${command.name} built-in command? This cannot be undone.`
			)
		)
			return;

		commandError = null;
		commandSuccess = null;

		try {
			const response = await fetch(`/api/commands/built-in/${command.id}`, {
				method: 'DELETE',
			});

			const result = await response.json();

			if (response.ok) {
				commandSuccess = `/${command.name} deleted`;
				const { invalidateAll } = await import('$app/navigation');
				await invalidateAll();
			} else {
				commandError = result.error || 'Failed to delete command';
			}
		} catch (error) {
			commandError = error.message;
		}
	}
</script>

<svelte:head>
	<title>Superadmin Panel | SpaceBot</title>
</svelte:head>

<div class="superadmin-dashboard card-grid">
	<header class="dashboard-header span-all">
		<div class="header-content">
			<div class="header-text">
				<h1>
					<span class="header-icon">👑</span>
					Superadmin Panel
				</h1>
				<p class="header-subtitle">Global bot statistics and management</p>
			</div>
		</div>
	</header>

	{#if !isLoaded}
		<!-- Loading State -->
		<div class="loading-state span-all">
			<div class="loading-spinner"></div>
			<p>Loading superadmin data...</p>
		</div>
	{:else}
		{#if botApp}
			<section class="bot-info-section span-all">
				<div class="bot-info-card">
					{#if botApp.icon}
						<img
							src="https://cdn.discordapp.com/app-icons/{botApp.id}/{botApp.icon}.png"
							alt={botApp.name}
							class="bot-avatar"
						/>
					{:else}
						<div class="bot-avatar-placeholder">
							<img
								src="/logo.webp"
								alt="SpaceBot"
								style="width:100%;height:100%;object-fit:cover;border-radius:50%;"
							/>
						</div>
					{/if}
					<div class="bot-details">
						<h2>{botApp.name}</h2>
						<p class="bot-id">ID: {botApp.id}</p>
						{#if botApp.description}
							<p class="bot-description">{botApp.description}</p>
						{/if}
						<div class="bot-badges">
							<span
								class="badge {botApp.isPublic ? 'badge-success' : 'badge-warning'}"
							>
								{botApp.isPublic ? 'Public Bot' : 'Private Bot'}
							</span>
						</div>
					</div>
				</div>
			</section>
		{/if}

		<!-- Summary Stats -->
		<section class="stats-section span-all">
			<h2 class="section-title">
				<span class="section-icon">📊</span>
				Overview
			</h2>
			<div class="stats-grid">
				<div class="stat-card stat-primary">
					<div class="stat-icon">🏠</div>
					<div class="stat-content">
						<span class="stat-value">{formatNumber(summary.totalGuilds)}</span>
						<span class="stat-label">Servers</span>
					</div>
				</div>
				<div class="stat-card stat-blue">
					<div class="stat-icon">👥</div>
					<div class="stat-content">
						<span class="stat-value">{formatNumber(summary.totalMembers)}</span>
						<span class="stat-label">Total Members</span>
					</div>
				</div>
				<div class="stat-card stat-purple">
					<div class="stat-icon">⚡</div>
					<div class="stat-content">
						<span class="stat-value">{formatNumber(globalStats.activeAutomations)}</span
						>
						<span class="stat-label">Active Automations</span>
					</div>
				</div>
				<div class="stat-card stat-green">
					<div class="stat-icon">💬</div>
					<div class="stat-content">
						<span class="stat-value">{formatNumber(globalStats.totalCommands)}</span>
						<span class="stat-label">Custom Commands</span>
					</div>
				</div>
			</div>
		</section>

		<!-- Database Stats -->
		<section class="stats-section">
			<h2 class="section-title">
				<span class="section-icon">🗄️</span>
				Database Statistics
			</h2>
			<div class="stats-grid stats-grid-small">
				<div class="stat-card-mini">
					<span class="stat-label">Total Automations</span>
					<span class="stat-value">{formatNumber(globalStats.totalAutomations)}</span>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Event Logs (30d)</span>
					<span class="stat-value">{formatNumber(globalStats.totalEventLogs)}</span>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Webhooks</span>
					<span class="stat-value">{formatNumber(globalStats.totalWebhooks)}</span>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Total Channels</span>
					<span class="stat-value">{formatNumber(summary.totalChannels)}</span>
				</div>
			</div>
		</section>

		<!-- Public Server Browser -->
		<section class="stats-section">
			<h2 class="section-title">
				<span class="section-icon">🪐</span>
				Public Server Browser
			</h2>
			<div class="stats-grid stats-grid-small">
				<div class="stat-card-mini">
					<span class="stat-label">Opted In</span>
					<span class="stat-value">{formatNumber(data.listingHealth?.optedIn ?? 0)}</span>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Visible at /servers</span>
					<span class="stat-value">{formatNumber(data.listingHealth?.visible ?? 0)}</span>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Hidden — Stale</span>
					<span class="stat-value"
						>{formatNumber(data.listingHealth?.hiddenByStaleness ?? 0)}</span
					>
				</div>
				<div class="stat-card-mini">
					<span class="stat-label">Taken Down</span>
					<span class="stat-value"
						>{formatNumber(data.listingHealth?.takenDown ?? 0)}</span
					>
				</div>
			</div>
			{#if data.listingHealth?.refreshStale}
				<!-- Listings are gated on guild_metadata freshness, so if the daily
				     refresh stops running every listing ages out and the browser
				     empties with no error anywhere. Say it loudly here. -->
				<p class="listing-health-warn">
					⚠️ Guild metadata has not been refreshed in over {data.listingFreshnessDays ??
						7}
					days{#if data.listingHealth?.lastRefresh}&nbsp;(last: {data.listingHealth
							.lastRefresh}){/if} — the public server browser will empty out until the daily
					refresh runs again.
				</p>
			{/if}
		</section>

		<section class="stats-section superadmin-settings-section">
			<div class="superadmin-settings-header">
				<h2 class="section-title">
					<span class="section-icon">📬</span>
					My DM Alerts
				</h2>
			</div>

			<p class="gateway-logs-hint">
				SpaceBot can DM you when these things happen. The choices are yours alone; other
				superadmins set their own.
			</p>

			{#each dmAlertGroups as group (group.group)}
				<fieldset class="dm-alert-group">
					<legend>{group.group}</legend>
					{#each group.items as item (item.key)}
						<!-- Switch is a real checkbox, so its change event bubbles to here. -->
						<div
							class="dm-alert-row"
							onchange={(event) =>
								setDmAlert(item.key, (event.target as HTMLInputElement).checked)}
						>
							<Switch
								name={`dm_alert_${item.key}`}
								label={item.label}
								description={item.description}
								checked={dmAlerts[item.key] === true}
								disabled={dmAlertSaving === item.key}
							/>
						</div>
					{/each}
				</fieldset>
			{/each}

			{#if dmAlertError}
				<div class="cmd-toast cmd-toast-error">
					<span>✗</span>
					{dmAlertError}
					<button class="cmd-toast-close" onclick={() => (dmAlertError = null)}>✕</button>
				</div>
			{/if}
		</section>

		<section class="stats-section superadmin-settings-section">
			<div class="superadmin-settings-header">
				<h2 class="section-title">
					<span class="section-icon">🧹</span>
					Message Purge
				</h2>
			</div>

			<p class="gateway-logs-hint">
				Server-wide delete sweeps (e.g. a <code>/spam</code> command deleting a user's messages
				across every channel) run as a durable background job that pages through history one batch
				at a time. Each batch scans up to one 100-message page; the first batch resolves the channel
				list.
			</p>

			<div class="purge-settings-row">
				<label class="purge-field">
					<span class="purge-field-label">Max scan batches per run</span>
					<input
						type="number"
						min="2"
						max="500"
						bind:value={purgeMaxBatches}
						class="purge-number-input"
					/>
				</label>

				<div class="purge-switch">
					<Switch
						bind:checked={purgeCheckpointContinue}
						label="Checkpoint & continue"
						description="When a run hits the batch cap, automatically re-queue to keep going instead of stopping. Off = stop and let the user re-run."
					/>
				</div>

				<div class="purge-settings-actions">
					<button
						class="btn btn-sm btn-primary"
						onclick={saveMessagePurgeSettings}
						disabled={purgeSaving}
					>
						{purgeSaving ? 'Saving...' : 'Save'}
					</button>
					{#if purgeSaved}
						<span class="purge-saved">✓ Saved</span>
					{/if}
				</div>
			</div>

			{#if purgeError}
				<div class="cmd-toast cmd-toast-error">
					<span>✗</span>
					{purgeError}
					<button class="cmd-toast-close" onclick={() => (purgeError = null)}>✕</button>
				</div>
			{/if}
		</section>

		<!-- Cron Jobs -->
		<section class="cron-section span-all">
			<h2 class="section-title">
				<span class="section-icon">⏰</span>
				Scheduled Jobs
			</h2>

			<div class="cron-jobs-grid">
				{#each cronJobs as job}
					<div class="cron-job-card {job.dangerous ? 'cron-job-dangerous' : ''}">
						<div class="cron-job-header">
							<div class="cron-job-info">
								<h3 class="cron-job-name">
									{#if job.dangerous}<span class="dangerous-icon">⚠️</span>{/if}
									{job.displayName}
								</h3>
								<p class="cron-job-description">{job.description}</p>
							</div>
							<button
								class="btn {job.dangerous ? 'btn-danger' : 'btn-primary'} btn-run"
								onclick={() => runCronJob(job.name, job.dangerous)}
								disabled={runningJobs[job.name]}
							>
								{#if runningJobs[job.name]}
									<span class="spinner-small"></span>
									Running...
								{:else}
									▶ Run Now
								{/if}
							</button>
						</div>

						<div class="cron-job-details">
							<div class="cron-detail">
								<span class="cron-label">Schedule</span>
								<span class="cron-value">
									{#if job.cronPattern}<code>{job.cronPattern}</code>{/if}
									<span class="cron-schedule-text">{job.schedule}</span>
								</span>
							</div>
							<div class="cron-detail">
								<span class="cron-label">Last Run</span>
								<span class="cron-value">
									{formatDate(job.lastRun)}
									{#if job.lastStatus}
										<span class="status-badge status-{job.lastStatus}"
											>{job.lastStatus}</span
										>
									{/if}
								</span>
							</div>
							{#if job.lastDuration}
								<div class="cron-detail">
									<span class="cron-label">Duration</span>
									<span class="cron-value"
										>{formatDuration(job.lastDuration)}</span
									>
								</div>
							{/if}
						</div>

						{#if jobResults[job.name]}
							<div
								class="cron-result {jobResults[job.name].success
									? 'result-success'
									: 'result-error'}"
							>
								{#if jobResults[job.name].success}
									<span class="result-icon">✓</span>
									<span
										>Completed in {formatDuration(
											jobResults[job.name].duration
										)}</span
									>
									{#if jobResults[job.name].result}
										<details class="result-details">
											<summary>View details</summary>
											<pre>{JSON.stringify(
													jobResults[job.name].result,
													null,
													2
												)}</pre>
										</details>
									{/if}
								{:else}
									<span class="result-icon">✗</span>
									<span>Failed: {jobResults[job.name].error}</span>
								{/if}
							</div>
						{/if}
					</div>
				{/each}
			</div>

			{#if cronJobHistory.length > 0}
				<div class="cron-history">
					<h3 class="subsection-title">Recent Executions</h3>
					<div class="history-table-wrapper">
						<table class="history-table">
							<thead>
								<tr>
									<th>Job</th>
									<th>Triggered</th>
									<th>Status</th>
									<th>Duration</th>
									<th>Time</th>
								</tr>
							</thead>
							<tbody>
								{#each paginatedHistory as entry}
									<tr>
										<td class="job-name-cell">
											{cronJobs.find((j) => j.name === entry.job_name)
												?.displayName || entry.job_name}
										</td>
										<td>
											<span
												class="trigger-badge trigger-{entry.triggered_by}"
											>
												{entry.triggered_by}
											</span>
										</td>
										<td>
											<span class="status-badge status-{entry.status}"
												>{entry.status}</span
											>
											{#if entry.status === 'running'}
												<button
													class="btn btn-sm btn-danger force-cancel-btn"
													onclick={() =>
														forceCancelJob(entry.id, entry.job_name)}
													title="Force cancel this stuck job"
												>
													✕
												</button>
											{/if}
										</td>
										<td class="duration-cell"
											>{formatDuration(entry.duration_ms)}</td
										>
										<td class="date-cell">{formatDate(entry.started_at)}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>

					{#if totalHistoryPages > 1}
						<div class="pagination">
							<button
								class="btn btn-sm btn-secondary"
								onclick={() => (historyPage = Math.max(1, historyPage - 1))}
								disabled={historyPage <= 1}
							>
								← Prev
							</button>
							<span class="page-info">Page {historyPage} of {totalHistoryPages}</span>
							<button
								class="btn btn-sm btn-secondary"
								onclick={() =>
									(historyPage = Math.min(totalHistoryPages, historyPage + 1))}
								disabled={historyPage >= totalHistoryPages}
							>
								Next →
							</button>
						</div>
					{/if}
				</div>
			{/if}
		</section>

		<!-- Built-in Commands -->
		<section class="builtin-commands-section span-all">
			<h2 class="section-title">
				<span class="section-icon">⚡</span>
				Built-in Commands
				<span class="section-subtitle">({builtInCommands.length} commands)</span>
			</h2>

			{#if commandSuccess}
				<div class="cmd-toast cmd-toast-success">
					<span>✓</span>
					{commandSuccess}
					<button class="cmd-toast-close" onclick={() => (commandSuccess = null)}
						>✕</button
					>
				</div>
			{/if}

			{#if commandError}
				<div class="cmd-toast cmd-toast-error">
					<span>✗</span>
					{commandError}
					<button class="cmd-toast-close" onclick={() => (commandError = null)}>✕</button>
				</div>
			{/if}

			<div class="builtin-commands-grid">
				{#each builtInCommands as command (command.id)}
					{#if editingCommand?.id === command.id}
						<!-- Editing Form -->
						<div class="command-card editing">
							<div class="command-edit-form">
								<div class="form-row">
									<span class="form-label">Name</span>
									<div class="input-with-prefix">
										<span class="input-prefix">/</span>
										<input
											type="text"
											bind:value={editingCommand.name}
											class="form-input"
											placeholder="command-name"
										/>
									</div>
								</div>
								<div class="form-row">
									<span class="form-label">Description</span>
									<input
										type="text"
										bind:value={editingCommand.description}
										class="form-input"
										placeholder="What does this command do?"
									/>
								</div>
								<div class="form-row">
									<span class="form-label">Response Type</span>
									<select
										bind:value={editingCommand.response_type}
										class="form-select"
									>
										{#each Object.entries(responseTypes) as [key, rt]}
											<option value={key}>{rt.label}</option>
										{/each}
									</select>
								</div>
								{#if editingCommand.response_type === 'message'}
									<div class="form-row">
										<span class="form-label">Response Message</span>
										<textarea
											bind:value={editingCommand.response_content}
											class="form-textarea"
											rows="3"
											placeholder="Response text..."></textarea>
									</div>
								{/if}
								{#if editingCommand.response_type === 'embed'}
									<div class="form-row">
										<span class="form-label">Embed Title</span>
										<input
											type="text"
											value={editingCommand.response_embed?.title ?? ''}
											oninput={(e) => {
												if (!editingCommand.response_embed)
													editingCommand.response_embed = {};
												editingCommand.response_embed.title = (
													e.target as HTMLInputElement
												).value;
											}}
											class="form-input"
											placeholder="Embed title"
										/>
									</div>
									<div class="form-row">
										<span class="form-label">Embed Description</span>
										<textarea
											value={editingCommand.response_embed?.description ?? ''}
											oninput={(e) => {
												if (!editingCommand.response_embed)
													editingCommand.response_embed = {};
												editingCommand.response_embed.description = (
													e.target as HTMLTextAreaElement
												).value;
											}}
											class="form-textarea"
											rows="3"
											placeholder="Embed description..."></textarea>
									</div>
								{/if}
								<div class="form-row form-row-inline">
									<Switch
										bind:checked={editingCommand.ephemeral}
										label="Ephemeral (only visible to user)"
									/>
								</div>
								<div class="form-actions">
									<button
										class="btn btn-primary btn-sm"
										onclick={saveCommand}
										disabled={commandSaving}
									>
										{commandSaving ? 'Saving...' : '💾 Save'}
									</button>
									<button
										class="btn btn-secondary btn-sm"
										onclick={cancelEditing}
									>
										Cancel
									</button>
								</div>
							</div>
						</div>
					{:else}
						<!-- Command Card -->
						<div class="command-card {command.enabled ? '' : 'disabled'}">
							<div class="command-header">
								<div class="command-name-row">
									<span class="command-slash">/</span>
									<span class="command-name">{command.name}</span>
								</div>
								<button
									class="toggle-btn {command.enabled ? 'enabled' : ''}"
									title={command.enabled ? 'Disable' : 'Enable'}
									onclick={() => toggleCommand(command)}
								>
									<span class="toggle-track">
										<span class="toggle-thumb"></span>
									</span>
								</button>
							</div>
							<div class="command-body">
								<p class="command-description">{command.description}</p>
								<div class="command-meta">
									<span class="meta-tag">
										{responseTypes[command.response_type]?.label ||
											command.response_type}
									</span>
									<span class="meta-tag">
										{command.ephemeral ? '👁️ Private' : '📢 Public'}
									</span>
								</div>
							</div>
							<div class="command-footer">
								<div class="command-stats">
									<span class="stat-mini" title="Times used"
										>🔄 {command.use_count || 0}</span
									>
								</div>
								<div class="command-actions">
									<button
										class="btn btn-sm btn-secondary"
										onclick={() => startEditing(command)}
									>
										✏️ Edit
									</button>
									<button
										class="btn btn-sm btn-danger"
										onclick={() => deleteCommand(command)}
									>
										🗑️
									</button>
								</div>
							</div>
						</div>
					{/if}
				{/each}
			</div>

			<!-- New Command Form -->
			{#if showNewCommandForm}
				<div class="new-command-card">
					<h3>Create Built-in Command</h3>
					<div class="command-edit-form">
						<div class="form-row">
							<span class="form-label">Name</span>
							<div class="input-with-prefix">
								<span class="input-prefix">/</span>
								<input
									type="text"
									bind:value={newCommand.name}
									class="form-input"
									placeholder="command-name"
								/>
							</div>
						</div>
						<div class="form-row">
							<span class="form-label">Description</span>
							<input
								type="text"
								bind:value={newCommand.description}
								class="form-input"
								placeholder="What does this command do?"
							/>
						</div>
						<div class="form-row">
							<span class="form-label">Response Type</span>
							<select bind:value={newCommand.response_type} class="form-select">
								{#each Object.entries(responseTypes) as [key, rt]}
									<option value={key}>{rt.label}</option>
								{/each}
							</select>
						</div>
						{#if newCommand.response_type === 'message'}
							<div class="form-row">
								<span class="form-label">Response Message</span>
								<textarea
									bind:value={newCommand.response_content}
									class="form-textarea"
									rows="3"
									placeholder="Response text..."></textarea>
							</div>
						{/if}
						{#if newCommand.response_type === 'embed'}
							<div class="form-row">
								<span class="form-label">Embed Title</span>
								<input
									type="text"
									value={newCommand.response_embed?.title ?? ''}
									oninput={(e) => {
										if (!newCommand.response_embed)
											newCommand.response_embed = {};
										newCommand.response_embed.title = (
											e.target as HTMLInputElement
										).value;
									}}
									class="form-input"
									placeholder="Embed title"
								/>
							</div>
							<div class="form-row">
								<span class="form-label">Embed Description</span>
								<textarea
									value={newCommand.response_embed?.description ?? ''}
									oninput={(e) => {
										if (!newCommand.response_embed)
											newCommand.response_embed = {};
										newCommand.response_embed.description = (
											e.target as HTMLTextAreaElement
										).value;
									}}
									class="form-textarea"
									rows="3"
									placeholder="Embed description..."></textarea>
							</div>
						{/if}
						<div class="form-row form-row-inline">
							<Switch
								bind:checked={newCommand.ephemeral}
								label="Ephemeral (only visible to user)"
							/>
						</div>
						<div class="form-actions">
							<button
								class="btn btn-primary btn-sm"
								onclick={createCommand}
								disabled={commandSaving}
							>
								{commandSaving ? 'Creating...' : '➕ Create Command'}
							</button>
							<button class="btn btn-secondary btn-sm" onclick={resetNewCommandForm}>
								Cancel
							</button>
						</div>
					</div>
				</div>
			{:else}
				<button
					class="btn btn-primary add-command-btn"
					onclick={() => (showNewCommandForm = true)}
				>
					➕ Add Built-in Command
				</button>
			{/if}
		</section>

		<!-- Integration Management -->
		<section class="integrations-management-section span-all">
			<h2 class="section-title">
				<span class="section-icon">🔌</span>
				External Integrations
			</h2>
			<a class="integrations-link-card" href="/admin/superadmin/integrations">
				<div class="integrations-link-body">
					<strong>Manage external integrations →</strong>
					<span
						>Register services by URL, issue tokens, and set official guilds on the
						dedicated page.</span
					>
				</div>
			</a>
		</section>

		<!-- Server List -->
		<section class="servers-section span-all">
			<h2 class="section-title">
				<span class="section-icon">🏠</span>
				All Servers ({guilds.length})
			</h2>

			{#if guilds.length > 0}
				<div class="servers-table-wrapper">
					<table class="servers-table">
						<thead>
							<tr>
								<th>Server</th>
								<th class="numeric">Members</th>
								<th class="numeric">Channels</th>
								<th class="numeric">Boost</th>
								<th>Last Updated</th>
								<th>Actions</th>
							</tr>
						</thead>
						<tbody>
							{#each guilds as guild}
								<tr>
									<td class="server-cell">
										{#if guild.icon}
											<img
												src="https://cdn.discordapp.com/icons/{guild.id}/{guild.icon}.png?size=32"
												alt=""
												class="server-icon-small"
											/>
										{:else}
											<div class="server-icon-placeholder-small">
												{guild.name?.charAt(0).toUpperCase() || '?'}
											</div>
										{/if}
										<div class="server-details">
											<span class="server-name">{guild.name}</span>
											<span class="server-id">{guild.id}</span>
										</div>
									</td>
									<td class="numeric">
										{guild.stats?.member_count || guild.approximate_member_count
											? formatNumber(
													guild.stats?.member_count ||
														guild.approximate_member_count
												)
											: '—'}
									</td>
									<td class="numeric">
										{guild.stats?.channel_count || '—'}
									</td>
									<td class="numeric">
										{#if guild.stats?.boost_level}
											<span class="boost-level"
												>Level {guild.stats.boost_level}</span
											>
										{:else}
											—
										{/if}
									</td>
									<td class="date-cell">
										{formatDate(guild.stats?.recorded_at)}
									</td>
									<td>
										<a
											href="/admin/{guild.id}"
											class="btn btn-sm btn-secondary"
										>
											Manage
										</a>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<div class="empty-state">
					<div class="empty-icon">
						<img src="/logo.webp" alt="SpaceBot" class="bot-logo-lg" />
					</div>
					<p>The bot is not in any servers yet.</p>
				</div>
			{/if}
		</section>

		<!-- Recent Activity by Guild -->
		{#if globalStats.recentActivityByGuild?.length > 0}
			<section class="activity-section span-all">
				<h2 class="section-title">
					<span class="section-icon">📈</span>
					Most Active Servers (Last 7 Days)
				</h2>
				<div class="activity-list">
					{#each globalStats.recentActivityByGuild as activity}
						{@const guild = guilds.find((g) => g.id === activity.guild_id)}
						<div class="activity-item">
							<div class="activity-guild">
								{#if guild?.icon}
									<img
										src="https://cdn.discordapp.com/icons/{guild.id}/{guild.icon}.png?size=32"
										alt=""
										class="server-icon-small"
									/>
								{:else}
									<div class="server-icon-placeholder-small">
										{guild?.name?.charAt(0).toUpperCase() || '?'}
									</div>
								{/if}
								<span class="guild-name">{guild?.name || activity.guild_id}</span>
							</div>
							<span class="activity-count"
								>{formatNumber(activity.event_count)} events</span
							>
						</div>
					{/each}
				</div>
			</section>
		{/if}
	{/if}
</div>

<style>
	.superadmin-dashboard {
		width: 100%;
		min-height: 100vh;
		--card-min: 44rem;
		column-gap: var(--space-6);
	}

	/* Header */
	.dashboard-header {
		margin-bottom: 2rem;
	}

	.header-content {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	@media (min-width: 640px) {
		.header-content {
			flex-direction: row;
			justify-content: space-between;
			align-items: flex-start;
		}
	}

	.header-content h1 {
		font-size: 1.5rem;
		font-weight: 700;
		margin: 0;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-text);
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
		margin: 0.5rem 0 0;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}

	/* Loading State */
	.loading-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 4rem 2rem;
		color: var(--color-text-muted);
		gap: 1rem;
	}

	.loading-spinner {
		width: 40px;
		height: 40px;
		border: 3px solid var(--color-border);
		border-top-color: var(--color-primary);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	/* Bot Info */
	.bot-info-section {
		margin-bottom: 2rem;
	}

	.bot-info-card {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: 1rem;
		padding: 1.25rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
	}

	@media (min-width: 640px) {
		.bot-info-card {
			flex-direction: row;
			align-items: center;
			text-align: left;
			gap: 1.5rem;
			padding: 1.5rem;
		}
	}

	.bot-avatar {
		width: 60px;
		height: 60px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.bot-avatar {
			width: 80px;
			height: 80px;
		}
	}

	.bot-avatar-placeholder {
		width: 60px;
		height: 60px;
		border-radius: 50%;
		background: var(--color-primary);
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 2rem;
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.bot-avatar-placeholder {
			width: 80px;
			height: 80px;
			font-size: 2.5rem;
		}
	}

	.bot-details h2 {
		margin: 0 0 0.25rem;
		font-size: 1.25rem;
		color: var(--color-text);
	}

	@media (min-width: 640px) {
		.bot-details h2 {
			font-size: 1.5rem;
		}
	}

	.bot-id {
		margin: 0 0 0.5rem;
		font-size: 0.85rem;
		color: var(--color-text-muted);
		font-family: monospace;
	}

	.bot-description {
		margin: 0 0 0.75rem;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}

	.bot-badges {
		display: flex;
		gap: 0.5rem;
	}

	.badge {
		display: inline-flex;
		align-items: center;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-full);
		font-size: 0.75rem;
		font-weight: 600;
	}

	.badge-success {
		background: var(--color-success-bg, rgba(34, 197, 94, 0.15));
		color: var(--color-success, #22c55e);
	}

	.badge-warning {
		background: var(--color-warning-bg, rgba(245, 158, 11, 0.15));
		color: var(--color-warning, #f59e0b);
	}

	/* Stats Section */
	.stats-section {
		margin-bottom: 2rem;
	}

	.superadmin-settings-section {
		padding: 1.5rem;
		border-radius: 1rem;
		background: linear-gradient(135deg, rgba(17, 24, 39, 0.92), rgba(31, 41, 55, 0.85));
		border: 1px solid rgba(148, 163, 184, 0.18);
	}

	.superadmin-settings-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		margin-bottom: 0.75rem;
	}

	.superadmin-settings-actions {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	@media (max-width: 720px) {
		.superadmin-settings-header {
			flex-direction: column;
			align-items: flex-start;
		}
	}

	.gateway-log-status {
		display: inline-flex;
		align-items: center;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-full);
		font-size: 0.75rem;
		font-weight: 700;
	}

	.gateway-log-status.enabled {
		background: var(--color-success-bg, rgba(34, 197, 94, 0.15));
		color: var(--color-success, #22c55e);
	}

	.gateway-log-status.disabled {
		background: rgba(148, 163, 184, 0.16);
		color: var(--color-text-muted);
	}

	.gateway-logs-hint {
		margin: 0 0 0.75rem;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}

	.purge-settings-row {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		gap: 1.25rem;
	}

	.purge-field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.purge-field-label {
		font-size: 0.85rem;
		font-weight: 600;
		color: var(--color-text-muted);
	}

	.purge-number-input {
		width: 7rem;
		padding: 0.5rem 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: 6px;
		background: var(--color-surface-elevated);
		color: var(--color-text);
		font-size: 0.95rem;
	}

	.purge-switch {
		max-width: 32rem;
	}

	.purge-settings-actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.purge-saved {
		color: var(--color-success, #22c55e);
		font-size: 0.85rem;
	}

	.section-title {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		font-size: 1.1rem;
		font-weight: 600;
		margin: 0 0 1rem;
		color: var(--color-text);
	}

	@media (min-width: 640px) {
		.section-title {
			font-size: 1.25rem;
		}
	}

	.section-icon {
		font-size: 1.1rem;
	}

	@media (min-width: 640px) {
		.section-icon {
			font-size: 1.25rem;
		}
	}

	.section-subtitle {
		font-size: 0.85rem;
		font-weight: 400;
		color: var(--color-text-muted);
		margin-left: 0.25rem;
	}

	.voice-charts-grid {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 1.5rem;
	}

	@media (max-width: 1200px) {
		.voice-charts-grid {
			grid-template-columns: repeat(2, 1fr);
		}
	}

	@media (max-width: 768px) {
		.voice-charts-grid {
			grid-template-columns: 1fr;
		}
	}

	.stats-grid {
		display: grid;
		grid-template-columns: repeat(2, 1fr);
		gap: 1rem;
	}

	@media (min-width: 768px) {
		.stats-grid {
			grid-template-columns: repeat(4, 1fr);
		}
	}

	.stats-grid-small {
		grid-template-columns: repeat(2, 1fr);
	}

	@media (min-width: 640px) {
		.stats-grid-small {
			grid-template-columns: repeat(4, 1fr);
		}
	}

	.stat-card {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.75rem;
		padding: 1rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
	}

	@media (min-width: 480px) {
		.stat-card {
			flex-direction: row;
			align-items: center;
			gap: 1rem;
			padding: 1.25rem;
		}
	}

	.stat-icon {
		font-size: 1.5rem;
		flex-shrink: 0;
	}

	@media (min-width: 480px) {
		.stat-icon {
			font-size: 2rem;
		}
	}

	.stat-content {
		display: flex;
		flex-direction: column;
	}

	.stat-value {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--color-text);
		line-height: 1.2;
	}

	@media (min-width: 480px) {
		.stat-value {
			font-size: 1.5rem;
		}
	}

	.stat-label {
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}

	@media (min-width: 480px) {
		.stat-label {
			font-size: 0.85rem;
		}
	}

	.stat-primary {
		border-left: 4px solid var(--color-primary);
	}

	.stat-blue {
		border-left: 4px solid #3b82f6;
	}

	.stat-purple {
		border-left: 4px solid var(--color-accent-light);
	}

	.stat-green {
		border-left: 4px solid #22c55e;
	}

	.stat-card-mini {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 1rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.stat-card-mini .stat-label {
		order: -1;
		font-size: 0.8rem;
	}

	.stat-card-mini .stat-value {
		font-size: 1.25rem;
	}

	.listing-health-warn {
		margin: 1rem 0 0;
		padding: 0.75rem 1rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-warning);
		background: var(--color-warning-soft);
		color: var(--color-text);
		font-size: 0.82rem;
		line-height: 1.5;
	}

	/* Servers Section */
	.servers-section {
		margin-bottom: 2rem;
	}

	.servers-table-wrapper {
		overflow-x: auto;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		-webkit-overflow-scrolling: touch;
	}

	.servers-table {
		width: 100%;
		border-collapse: separate;
		border-spacing: 0;
		font-size: 0.8rem;
		min-width: 500px;
	}

	@media (min-width: 768px) {
		.servers-table {
			font-size: 0.9rem;
			min-width: auto;
		}
	}

	.servers-table th,
	.servers-table td {
		padding: 0.75rem 0.75rem;
		text-align: left;
		border-bottom: 1px solid var(--color-border);
	}

	@media (min-width: 768px) {
		.servers-table th,
		.servers-table td {
			padding: 1rem 1rem;
		}
	}

	.servers-table th {
		font-weight: 600;
		color: var(--color-text-muted);
		background: var(--color-surface-elevated);
		font-size: 0.65rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	@media (min-width: 768px) {
		.servers-table th {
			font-size: 0.8rem;
		}
	}

	.servers-table tbody tr:last-child td {
		border-bottom: none;
	}

	.servers-table tbody tr:hover {
		background: var(--color-surface-hover);
	}

	.servers-table .numeric {
		text-align: right;
	}

	.server-cell {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}

	.server-icon-small {
		width: 32px;
		height: 32px;
		border-radius: 50%;
		flex-shrink: 0;
	}

	.server-icon-placeholder-small {
		width: 32px;
		height: 32px;
		border-radius: 50%;
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.875rem;
		font-weight: 600;
		flex-shrink: 0;
	}

	.server-details {
		display: flex;
		flex-direction: column;
	}

	.server-name {
		font-weight: 500;
		color: var(--color-text);
	}

	.server-id {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		font-family: monospace;
	}

	.date-cell {
		color: var(--color-text-muted);
		font-size: 0.85rem;
		white-space: nowrap;
	}

	.boost-level {
		color: #f472b6;
		font-weight: 500;
	}

	/* Activity Section */
	.activity-section {
		margin-bottom: 1.5rem;
	}

	@media (min-width: 768px) {
		.activity-section {
			margin-bottom: 2rem;
		}
	}

	.activity-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 0.5rem;
	}

	@media (min-width: 640px) {
		.activity-list {
			gap: 0.5rem;
			padding: 0.5rem;
		}
	}

	.activity-item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.75rem 0.75rem;
		border-radius: var(--radius-md);
		transition: background var(--transition-fast);
		gap: 0.5rem;
	}

	@media (min-width: 640px) {
		.activity-item {
			padding: 0.75rem 1rem;
		}
	}

	.activity-item:hover {
		background: var(--color-surface-hover);
	}

	.activity-guild {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}

	@media (min-width: 640px) {
		.activity-guild {
			gap: 0.75rem;
		}
	}

	.guild-name {
		font-weight: 500;
		color: var(--color-text);
		font-size: 0.85rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	@media (min-width: 640px) {
		.guild-name {
			font-size: 1rem;
		}
	}

	.activity-count {
		font-size: 0.8rem;
		color: var(--color-text-muted);
		font-weight: 500;
		white-space: nowrap;
		flex-shrink: 0;
	}

	@media (min-width: 640px) {
		.activity-count {
			font-size: 0.9rem;
		}
	}

	/* Empty State */
	.empty-state {
		text-align: center;
		padding: 2rem 1.5rem;
		background: var(--color-surface);
		border: 2px dashed var(--color-border);
		border-radius: var(--radius-lg);
	}

	@media (min-width: 640px) {
		.empty-state {
			padding: 3rem 2rem;
		}
	}

	.empty-icon {
		font-size: 2.5rem;
		margin-bottom: 0.75rem;
	}

	@media (min-width: 640px) {
		.empty-icon {
			font-size: 3rem;
			margin-bottom: 1rem;
		}
	}

	.empty-state p {
		color: var(--color-text-muted);
		margin: 0;
	}

	.btn-run {
		white-space: nowrap;
		width: 100%;
		justify-content: center;
	}

	@media (min-width: 640px) {
		.btn-run {
			width: auto;
		}
	}

	/* Cron Jobs Section */
	.cron-section {
		margin-bottom: 1.5rem;
	}

	@media (min-width: 768px) {
		.cron-section {
			margin-bottom: 2rem;
		}
	}

	.cron-jobs-grid {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.cron-job-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
	}

	.cron-job-card.cron-job-dangerous {
		border-color: var(--color-error, #ef4444);
		background: rgba(239, 68, 68, 0.05);
	}

	.dangerous-icon {
		margin-right: 0.25rem;
	}

	@media (min-width: 640px) {
		.cron-job-card {
			padding: 1.25rem;
		}
	}

	.cron-job-header {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	@media (min-width: 640px) {
		.cron-job-header {
			flex-direction: row;
			justify-content: space-between;
			align-items: flex-start;
			gap: 1rem;
		}
	}

	.cron-job-info {
		flex: 1;
	}

	.cron-job-name {
		margin: 0 0 0.25rem;
		font-size: 1rem;
		font-weight: 600;
		color: var(--color-text);
	}

	@media (min-width: 640px) {
		.cron-job-name {
			font-size: 1.1rem;
		}
	}

	.cron-job-description {
		margin: 0;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	@media (min-width: 640px) {
		.cron-job-description {
			font-size: 0.9rem;
		}
	}

	.cron-job-details {
		display: grid;
		grid-template-columns: repeat(2, 1fr);
		gap: 0.75rem;
		padding-top: 1rem;
		border-top: 1px solid var(--color-border);
	}

	@media (min-width: 640px) {
		.cron-job-details {
			display: flex;
			flex-wrap: wrap;
			gap: 1rem 2rem;
		}
	}

	.cron-detail {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.cron-label {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.cron-value {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.8rem;
		color: var(--color-text);
	}

	@media (min-width: 640px) {
		.cron-value {
			gap: 0.5rem;
			font-size: 0.9rem;
		}
	}

	.cron-value code {
		background: var(--color-surface-elevated);
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-sm);
		font-family: monospace;
		font-size: 0.75rem;
	}

	@media (min-width: 640px) {
		.cron-value code {
			padding: 0.25rem 0.5rem;
			font-size: 0.85rem;
		}
	}

	.cron-schedule-text {
		color: var(--color-text-muted);
		font-size: 0.75rem;
	}

	@media (min-width: 640px) {
		.cron-schedule-text {
			font-size: 0.85rem;
		}
	}

	.status-badge {
		display: inline-flex;
		align-items: center;
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-full);
		font-size: 0.7rem;
		font-weight: 600;
		text-transform: uppercase;
	}

	.status-success {
		background: var(--color-success-bg, rgba(34, 197, 94, 0.15));
		color: var(--color-success, #22c55e);
	}

	.status-failed {
		background: var(--color-error-bg, rgba(239, 68, 68, 0.15));
		color: var(--color-error, #ef4444);
	}

	.status-running {
		background: var(--color-warning-bg, rgba(245, 158, 11, 0.15));
		color: var(--color-warning, #f59e0b);
	}

	.force-cancel-btn {
		margin-left: 0.5rem;
		padding: 0.125rem 0.5rem;
		font-size: 0.65rem;
		vertical-align: middle;
	}

	.cron-result {
		margin-top: 1rem;
		padding: 0.75rem 1rem;
		border-radius: var(--radius-md);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.9rem;
	}

	.result-success {
		background: var(--color-success-bg, rgba(34, 197, 94, 0.1));
		border: 1px solid var(--color-success, #22c55e);
		color: var(--color-success, #22c55e);
	}

	.result-error {
		background: var(--color-error-bg, rgba(239, 68, 68, 0.1));
		border: 1px solid var(--color-error, #ef4444);
		color: var(--color-error, #ef4444);
	}

	.result-icon {
		font-weight: 700;
	}

	.result-details {
		width: 100%;
		margin-top: 0.5rem;
	}

	.result-details summary {
		cursor: pointer;
		font-size: 0.8rem;
		color: inherit;
		opacity: 0.8;
	}

	.result-details pre {
		margin: 0.5rem 0 0;
		padding: 0.75rem;
		background: var(--color-surface);
		border-radius: var(--radius-sm);
		font-size: 0.75rem;
		overflow-x: auto;
		color: var(--color-text);
	}

	.spinner-small {
		width: 14px;
		height: 14px;
		border: 2px solid var(--color-fixed-border-dark-soft);
		border-top-color: currentColor;
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}

	/* Cron History */
	.cron-history {
		margin-top: 1.5rem;
	}

	.pagination {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.75rem;
		padding: 1rem 0 0;
	}

	.page-info {
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.subsection-title {
		font-size: 1rem;
		font-weight: 600;
		margin: 0 0 1rem;
		color: var(--color-text);
	}

	.history-table-wrapper {
		overflow-x: auto;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		-webkit-overflow-scrolling: touch;
	}

	.history-table {
		width: 100%;
		border-collapse: separate;
		border-spacing: 0;
		font-size: 0.75rem;
	}

	@media (min-width: 640px) {
		.history-table {
			font-size: 0.85rem;
		}
	}

	.history-table th,
	.history-table td {
		padding: 0.5rem 0.75rem;
		text-align: left;
		border-bottom: 1px solid var(--color-border);
	}

	@media (min-width: 640px) {
		.history-table th,
		.history-table td {
			padding: 0.75rem 1rem;
		}
	}

	.history-table th {
		font-weight: 600;
		color: var(--color-text-muted);
		background: var(--color-surface-elevated);
		font-size: 0.65rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	@media (min-width: 640px) {
		.history-table th {
			font-size: 0.75rem;
		}
	}

	.history-table tbody tr:last-child td {
		border-bottom: none;
	}

	.history-table tbody tr:hover {
		background: var(--color-surface-hover);
	}

	.job-name-cell {
		font-weight: 500;
		color: var(--color-text);
	}

	.duration-cell {
		font-family: monospace;
		color: var(--color-text-muted);
	}

	.trigger-badge {
		display: inline-flex;
		align-items: center;
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-full);
		font-size: 0.7rem;
		font-weight: 500;
	}

	.trigger-cron {
		background: var(--color-surface-elevated);
		color: var(--color-text-muted);
	}

	.trigger-manual {
		background: var(--color-primary-bg, rgba(251, 191, 36, 0.15));
		color: var(--color-primary);
	}

	/* Chart Sections */
	.chart-section {
		margin-bottom: 1.5rem;
	}

	@media (min-width: 768px) {
		.chart-section {
			margin-bottom: 2rem;
		}
	}

	.section-subtitle {
		display: block;
		font-size: 0.75rem;
		font-weight: 400;
		color: var(--color-text-muted);
		margin-left: 0;
		margin-top: 0.25rem;
	}

	@media (min-width: 640px) {
		.section-subtitle {
			display: inline;
			font-size: 0.8rem;
			margin-left: 0.5rem;
			margin-top: 0;
		}
	}

	/* Integration Management Section */
	.integrations-management-section {
		margin-bottom: 2rem;
	}

	.integrations-link-card {
		display: block;
		border: 1px solid var(--color-border);
		border-radius: 0.75rem;
		padding: 1rem 1.25rem;
		background: var(--color-surface);
		text-decoration: none;
		color: inherit;
		transition: border-color 0.15s;
	}

	.integrations-link-card:hover {
		border-color: var(--color-primary);
	}

	.integrations-link-body {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.integrations-link-body span {
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.btn-danger {
		background: rgba(239, 68, 68, 0.15);
		color: #ef4444;
		border: 1px solid rgba(239, 68, 68, 0.3);
	}

	.btn-danger:hover {
		background: rgba(239, 68, 68, 0.25);
	}

	.empty-text {
		color: var(--color-text-muted);
		font-size: 0.875rem;
	}

	/* Built-in Commands Section */
	.builtin-commands-section {
		margin-bottom: 2rem;
	}

	.builtin-commands-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 1rem;
		margin-bottom: 1rem;
	}

	@media (min-width: 640px) {
		.builtin-commands-grid {
			grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
		}
	}

	.command-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		overflow: hidden;
		transition:
			transform 0.2s,
			box-shadow 0.2s;
	}

	.command-card:hover {
		transform: translateY(-1px);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
	}

	.command-card.disabled {
		opacity: 0.55;
	}

	.command-card.editing {
		border-color: var(--color-primary);
		border-width: 2px;
	}

	.command-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 0.75rem 1rem;
		background: var(--color-surface-elevated);
		border-bottom: 1px solid var(--color-border);
	}

	.command-name-row {
		display: flex;
		align-items: center;
		gap: 0.125rem;
	}

	.command-slash {
		color: var(--color-primary);
		font-weight: 700;
		font-size: 1.1rem;
	}

	.command-name {
		font-weight: 600;
		font-size: 1rem;
		color: var(--color-text);
	}

	.toggle-btn {
		background: none;
		border: none;
		cursor: pointer;
		padding: 0;
	}

	.toggle-track {
		display: block;
		width: 40px;
		height: 22px;
		background: var(--color-surface-elevated);
		border: 2px solid var(--color-border);
		border-radius: 11px;
		position: relative;
		transition:
			background 0.2s,
			border-color 0.2s;
	}

	.toggle-btn.enabled .toggle-track {
		background: var(--color-primary);
		border-color: var(--color-primary);
	}

	.toggle-thumb {
		position: absolute;
		top: 1px;
		left: 1px;
		width: 16px;
		height: 16px;
		background: white;
		border-radius: 50%;
		transition: transform 0.2s;
	}

	.toggle-btn.enabled .toggle-thumb {
		transform: translateX(18px);
	}

	.command-body {
		padding: 0.75rem 1rem;
	}

	.command-description {
		margin: 0 0 0.5rem;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.command-meta {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.meta-tag {
		font-size: 0.7rem;
		padding: 0.125rem 0.5rem;
		background: var(--color-surface-elevated);
		border-radius: var(--radius-sm);
		color: var(--color-text-muted);
	}

	.command-footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 0.5rem 1rem;
		border-top: 1px solid var(--color-border);
	}

	.command-stats {
		display: flex;
		gap: 0.75rem;
	}

	.stat-mini {
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}

	.command-actions {
		display: flex;
		gap: 0.5rem;
	}

	/* Command Edit Form */
	.command-edit-form {
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.form-row {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.form-row-inline {
		flex-direction: row;
		align-items: center;
	}

	.form-label {
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}

	.form-input,
	.form-select,
	.form-textarea {
		padding: 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text);
		font-size: 0.9rem;
		font-family: inherit;
		width: 100%;
	}

	.form-input:focus,
	.form-select:focus,
	.form-textarea:focus {
		outline: none;
		border-color: var(--color-primary);
	}

	.form-textarea {
		resize: vertical;
		min-height: 60px;
	}

	.input-with-prefix {
		display: flex;
		align-items: center;
	}

	.input-prefix {
		padding: 0.5rem 0.25rem 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-right: none;
		border-radius: var(--radius-md) 0 0 var(--radius-md);
		color: var(--color-primary);
		font-weight: 700;
		font-size: 1rem;
	}

	.input-with-prefix .form-input {
		border-radius: 0 var(--radius-md) var(--radius-md) 0;
	}

	.form-actions {
		display: flex;
		gap: 0.5rem;
		padding-top: 0.5rem;
	}

	.new-command-card {
		background: var(--color-surface);
		border: 2px dashed var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1.25rem;
		margin-top: 0.5rem;
	}

	.new-command-card h3 {
		margin: 0 0 1rem;
		font-size: 1rem;
		color: var(--color-text);
	}

	.add-command-btn {
		margin-top: 0.5rem;
	}

	/* Toast Messages */
	.cmd-toast {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		border-radius: var(--radius-md);
		margin-bottom: 1rem;
		font-size: 0.9rem;
	}

	.cmd-toast-success {
		background: var(--color-success-bg, rgba(34, 197, 94, 0.1));
		border: 1px solid var(--color-success, #22c55e);
		color: var(--color-success, #22c55e);
	}

	.cmd-toast-error {
		background: var(--color-error-bg, rgba(239, 68, 68, 0.1));
		border: 1px solid var(--color-error, #ef4444);
		color: var(--color-error, #ef4444);
	}

	.cmd-toast-close {
		margin-left: auto;
		background: none;
		border: none;
		color: inherit;
		cursor: pointer;
		font-size: 1rem;
		padding: 0 0.25rem;
		opacity: 0.7;
	}

	.cmd-toast-close:hover {
		opacity: 1;
	}

	.bot-logo-lg {
		height: 3rem;
		width: auto;
		border-radius: 8px;
	}

	.dm-alert-group {
		margin: 0 0 1rem;
		padding: 0.5rem 1rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.dm-alert-group legend {
		padding: 0 0.25rem;
		font-size: 0.9rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.dm-alert-row {
		padding: 0.5rem 0;
	}

	@media (min-width: 1100px) {
		.cron-jobs-grid,
		.activity-list {
			display: grid;
			grid-template-columns: repeat(auto-fill, minmax(min(28rem, 100%), 1fr));
			align-items: start;
		}
	}
</style>
