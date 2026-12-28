<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from '$lib/toast.svelte.js';
	import ChannelSelector from '$lib/components/ChannelSelector.svelte';
	import { EVENT_CATEGORIES } from '$lib/db/logger.js';
	import { TIMEZONE_OPTIONS } from '$lib/timezone.js';
	import { getTranslator } from '$lib/i18n.js';
	import TrustedHtml from '$lib/components/TrustedHtml.svelte';
	import RoleSelector from '$lib/components/RoleSelector.svelte';
	import Switch from '$lib/components/Switch.svelte';

	const tr = getTranslator();
	const { data, form } = $props();

	let autoSaveTimer = null;
	let settingsFormEl = $state(null);

	// Fire a toast once per new form action result
	let lastFormResult;
	$effect(() => {
		if (form && form !== lastFormResult && form.message) {
			lastFormResult = form;
			toast[form.success ? 'success' : 'error'](form.message);
		}
	});

	/** Auto-save: debounce and submit the settings form */
	function autoSave() {
		if (autoSaveTimer) clearTimeout(autoSaveTimer);
		autoSaveTimer = setTimeout(() => {
			if (settingsFormEl) {
				settingsFormEl.requestSubmit();
			}
		}, 500);
	}

	// Track the server ID to detect when we navigate to a different server
	// svelte-ignore state_referenced_locally
	let lastServerId = $state(data.serverId);

	// Local state for form fields - initialized from data, re-synced via $effect below.
	// These are mutable form values that the user edits, so they must be $state, not $derived.
	// svelte-ignore state_referenced_locally
	let loggingChannelId = $state(data.settings?.loggingChannelId || '');
	// svelte-ignore state_referenced_locally
	let announcementChannelId = $state(data.settings?.announcementChannelId || '');

	// Log embed color settings per category
	const defaultEmbedColors = {
		message: '#3498db',
		member: '#2ecc71',
		guild: '#9b59b6',
		channel: '#e67e22',
		role: '#f1c40f',
		moderation: '#e74c3c',
		voice: '#1abc9c',
		reaction: '#ff6b6b',
		interaction: '#5865f2',
		emoji: '#f1c40f',
		invite: '#3498db',
		thread: '#2ecc71',
		event: '#7289da',
		github: '#24292e',
	};
	// svelte-ignore state_referenced_locally
	let logEmbedColors = $state({
		...defaultEmbedColors,
		...(data.settings?.logEmbedColors || {}),
	});

	// Serialize embed colors for hidden form input
	const logEmbedColorsJson = $derived(JSON.stringify(logEmbedColors));

	// Excluded categories state
	// svelte-ignore state_referenced_locally
	let excludedCategories = $state(data.settings?.excludedCategories || []);
	const excludedCategoriesJson = $derived(JSON.stringify(excludedCategories));

	function toggleCategory(key) {
		if (excludedCategories.includes(key)) {
			excludedCategories = excludedCategories.filter((c) => c !== key);
		} else {
			excludedCategories = [...excludedCategories, key];
		}
		autoSave();
	}

	function resetEmbedColor(category) {
		logEmbedColors[category] = defaultEmbedColors[category] || '#95a5a6';
		autoSave();
	}

	function resetAllEmbedColors() {
		logEmbedColors = { ...defaultEmbedColors };
		autoSave();
	}

	// Timezone setting
	// svelte-ignore state_referenced_locally
	let timezone = $state(data.settings?.timezone || '');
	// svelte-ignore state_referenced_locally
	let brandingDisplayName = $state(data.branding?.display_name || '');
	// svelte-ignore state_referenced_locally
	let brandingAccentColor = $state(data.branding?.accent_color || '#5865f2');
	// svelte-ignore state_referenced_locally
	let brandingLogoUrl = $state(data.branding?.logo_url || '');
	// svelte-ignore state_referenced_locally
	let brandingBannerUrl = $state(data.branding?.banner_url || '');
	// svelte-ignore state_referenced_locally
	let brandingTagline = $state(data.branding?.public_tagline || '');

	// Browser timezone detection
	let browserTimezone = $state('');
	let browserTime = $state('');

	$effect(() => {
		try {
			browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		} catch {
			browserTimezone = 'Unknown';
		}

		function tick() {
			const tz = timezone || browserTimezone;
			browserTime = new Date().toLocaleTimeString('en-US', {
				hour: 'numeric',
				minute: '2-digit',
				second: '2-digit',
				hour12: true,
				timeZone: tz,
			});
		}
		tick();
		const interval = setInterval(tick, 1000);
		return () => clearInterval(interval);
	});

	// Permission settings state
	// svelte-ignore state_referenced_locally
	let viewDashboardPerm = $state(
		data.permissionSettings?.viewDashboard?.permission || 'MANAGE_GUILD'
	);
	// svelte-ignore state_referenced_locally
	let viewLogsPerm = $state(data.permissionSettings?.viewLogs?.permission || 'MANAGE_GUILD');
	// svelte-ignore state_referenced_locally
	let manageAutomationsPerm = $state(
		data.permissionSettings?.manageAutomations?.permission || 'MANAGE_GUILD'
	);
	// svelte-ignore state_referenced_locally
	let manageCommandsPerm = $state(
		data.permissionSettings?.manageCommands?.permission || 'MANAGE_GUILD'
	);
	// svelte-ignore state_referenced_locally
	let viewDashboardRoles = $state(
		(data.permissionSettings?.viewDashboard?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let viewLogsRoles = $state((data.permissionSettings?.viewLogs?.roles || []).join(','));
	// svelte-ignore state_referenced_locally
	let manageAutomationsRoles = $state(
		(data.permissionSettings?.manageAutomations?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let manageCommandsRoles = $state(
		(data.permissionSettings?.manageCommands?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let manageReleasesRoles = $state(
		(data.permissionSettings?.manageReleases?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let manageContractsRoles = $state(
		(data.permissionSettings?.manageContracts?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let downloadRecordsRoles = $state(
		(data.permissionSettings?.downloadRecords?.roles || []).join(',')
	);
	// svelte-ignore state_referenced_locally
	let localRunnerEnabled = $state(Boolean(data.permissionSettings?.localRunnerAssist?.enabled));
	// svelte-ignore state_referenced_locally
	let localRunnerAllowedUsers = $state(
		(data.permissionSettings?.localRunnerAssist?.allowedUserIds || []).join('\n')
	);

	// Webhook state
	let showWebhookModal = $state(false);
	let editingWebhook = $state(null);
	let webhookSaving = $state(false);
	let webhookName = $state('');
	let webhookDescription = $state('');
	let webhookUrl = $state('');
	let webhookMethod = $state('POST');
	let webhookHeaders = $state('');
	let webhookEnabled = $state(true);
	let deleteConfirmId = $state(null);

	function openWebhookModal(webhook = null) {
		if (webhook) {
			editingWebhook = webhook;
			webhookName = webhook.name;
			webhookDescription = webhook.description || '';
			webhookUrl = webhook.url;
			webhookMethod = webhook.method || 'POST';
			webhookHeaders = Object.entries(webhook.headers || {})
				.map(([k, v]) => `${k}: ${v}`)
				.join('\n');
			webhookEnabled = webhook.enabled;
		} else {
			editingWebhook = null;
			webhookName = '';
			webhookDescription = '';
			webhookUrl = '';
			webhookMethod = 'POST';
			webhookHeaders = '';
			webhookEnabled = true;
		}
		showWebhookModal = true;
	}

	function closeWebhookModal() {
		showWebhookModal = false;
		editingWebhook = null;
	}

	// Re-sync when navigating to a different server or when data is reloaded after save
	$effect(() => {
		// Only re-sync if server changed or we're not currently saving
		// This prevents the $effect from overwriting user's in-progress changes
		const serverChanged = data.serverId !== lastServerId;
		if (serverChanged) {
			lastServerId = data.serverId;
		}

		// Always sync from data - the form enhance uses invalidateAll which reloads data
		loggingChannelId = data.settings?.loggingChannelId || '';
		announcementChannelId = data.settings?.announcementChannelId || '';
		logEmbedColors = { ...defaultEmbedColors, ...(data.settings?.logEmbedColors || {}) };
		excludedCategories = data.settings?.excludedCategories || [];
		timezone = data.settings?.timezone || '';
		brandingDisplayName = data.branding?.display_name || '';
		brandingAccentColor = data.branding?.accent_color || '#5865f2';
		brandingLogoUrl = data.branding?.logo_url || '';
		brandingBannerUrl = data.branding?.banner_url || '';
		brandingTagline = data.branding?.public_tagline || '';
		viewDashboardPerm = data.permissionSettings?.viewDashboard?.permission || 'MANAGE_GUILD';
		viewLogsPerm = data.permissionSettings?.viewLogs?.permission || 'MANAGE_GUILD';
		manageAutomationsPerm =
			data.permissionSettings?.manageAutomations?.permission || 'MANAGE_GUILD';
		manageCommandsPerm = data.permissionSettings?.manageCommands?.permission || 'MANAGE_GUILD';
		viewDashboardRoles = (data.permissionSettings?.viewDashboard?.roles || []).join(',');
		viewLogsRoles = (data.permissionSettings?.viewLogs?.roles || []).join(',');
		manageAutomationsRoles = (data.permissionSettings?.manageAutomations?.roles || []).join(
			','
		);
		manageCommandsRoles = (data.permissionSettings?.manageCommands?.roles || []).join(',');
		manageReleasesRoles = (data.permissionSettings?.manageReleases?.roles || []).join(',');
		manageContractsRoles = (data.permissionSettings?.manageContracts?.roles || []).join(',');
		downloadRecordsRoles = (data.permissionSettings?.downloadRecords?.roles || []).join(',');
		localRunnerEnabled = Boolean(data.permissionSettings?.localRunnerAssist?.enabled);
		localRunnerAllowedUsers = (
			data.permissionSettings?.localRunnerAssist?.allowedUserIds || []
		).join('\n');
	});
</script>

<svelte:head>
	<title
		>{tr('settings.metaTitle', { name: data.guild?.name || tr('adash.serverFallback') })}</title
	>
</svelte:head>

<div class="app-page settings-page">
	<header class="page-header">
		<a href="/admin/{data.serverId}" class="back-link">{tr('account.backToDashboard')}</a>
		<div class="header-content">
			<h1>
				<span class="header-icon">⚙️</span>
				{tr('adash.serverSettings')}
			</h1>
			<p class="header-desc">
				{tr('settings.headerDesc', { name: data.guild?.name || tr('settings.thisServer') })}
			</p>
		</div>
	</header>

	<form
		bind:this={settingsFormEl}
		method="POST"
		action="?/updateSettings"
		use:enhance={() => {
			return async ({ update }) => {
				await update({ reset: false, invalidateAll: true });
			};
		}}
		class="settings-columns"
	>
		<!-- Dashboard Access Permissions - Most Important! -->
		<section class="settings-section permissions-section">
			<h2>
				<span class="section-icon">🔐</span>
				{tr('settings.permissionsTitle')}
				<span class="important-badge">{tr('settings.important')}</span>
			</h2>
			<p class="section-desc"><TrustedHtml html={tr('settings.permissionsDesc')} /></p>

			<div class="settings-card">
				<!-- View Dashboard -->
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">📊 {tr('settings.viewDashboard')}</span>
						<span class="permission-desc">{tr('settings.viewDashboardDesc')}</span>
					</div>
					<div class="permission-control">
						<select
							name="viewDashboardPerm"
							bind:value={viewDashboardPerm}
							class="permission-select"
							onchange={autoSave}
						>
							{#each data.discordPermissions as perm}
								<option value={perm.value}>{perm.label}</option>
							{/each}
						</select>
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="viewDashboardRoles"
								multiple={true}
								bind:value={viewDashboardRoles}
								placeholder={tr('settings.alsoRoles')}
							/>
						</div>
					</div>
				</div>

				<!-- View Logs -->
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">📜 {tr('settings.viewLogs')}</span>
						<span class="permission-desc">{tr('settings.viewLogsDesc')}</span>
					</div>
					<div class="permission-control">
						<select
							name="viewLogsPerm"
							bind:value={viewLogsPerm}
							class="permission-select"
							onchange={autoSave}
						>
							{#each data.discordPermissions as perm}
								<option value={perm.value}>{perm.label}</option>
							{/each}
						</select>
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="viewLogsRoles"
								multiple={true}
								bind:value={viewLogsRoles}
								placeholder={tr('settings.alsoRoles')}
							/>
						</div>
					</div>
				</div>

				<!-- Manage Automations -->
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">⚡ {tr('settings.manageAutomations')}</span>
						<span class="permission-desc">{tr('settings.manageAutomationsDesc')}</span>
					</div>
					<div class="permission-control">
						<select
							name="manageAutomationsPerm"
							bind:value={manageAutomationsPerm}
							class="permission-select"
							onchange={autoSave}
						>
							{#each data.discordPermissions as perm}
								<option value={perm.value}>{perm.label}</option>
							{/each}
						</select>
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="manageAutomationsRoles"
								multiple={true}
								bind:value={manageAutomationsRoles}
								placeholder={tr('settings.alsoRoles')}
							/>
						</div>
					</div>
				</div>

				<!-- Manage Commands -->
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">💬 {tr('settings.manageCommands')}</span>
						<span class="permission-desc">{tr('settings.manageCommandsDesc')}</span>
					</div>
					<div class="permission-control">
						<select
							name="manageCommandsPerm"
							bind:value={manageCommandsPerm}
							class="permission-select"
							onchange={autoSave}
						>
							{#each data.discordPermissions as perm}
								<option value={perm.value}>{perm.label}</option>
							{/each}
						</select>
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="manageCommandsRoles"
								multiple={true}
								bind:value={manageCommandsRoles}
								placeholder={tr('settings.alsoRoles')}
							/>
						</div>
					</div>
				</div>

				<!-- Sensitive sections: roles only. Administrators and the owner always have them. -->
				<p class="permission-note">{tr('settings.sensitiveNote')}</p>
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">🎫 {tr('settings.manageReleases')}</span>
						<span class="permission-desc">{tr('settings.manageReleasesDesc')}</span>
					</div>
					<div class="permission-control">
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="manageReleasesRoles"
								multiple={true}
								bind:value={manageReleasesRoles}
								placeholder={tr('settings.onlyRoles')}
							/>
						</div>
					</div>
				</div>
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">✍️ {tr('settings.manageContracts')}</span>
						<span class="permission-desc">{tr('settings.manageContractsDesc')}</span>
					</div>
					<div class="permission-control">
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="manageContractsRoles"
								multiple={true}
								bind:value={manageContractsRoles}
								placeholder={tr('settings.onlyRoles')}
							/>
						</div>
					</div>
				</div>
				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">📥 {tr('settings.downloadRecords')}</span>
						<span class="permission-desc">{tr('settings.downloadRecordsDesc')}</span>
					</div>
					<div class="permission-control">
						<div class="permission-roles" onchange={autoSave}>
							<RoleSelector
								guildId={data.serverId}
								name="downloadRecordsRoles"
								multiple={true}
								bind:value={downloadRecordsRoles}
								placeholder={tr('settings.onlyRoles')}
							/>
						</div>
					</div>
				</div>

				<!-- Server Settings - Always Admin -->
				<div class="permission-row locked">
					<div class="permission-info">
						<span class="permission-label">⚙️ {tr('adash.serverSettings')}</span>
						<span class="permission-desc">{tr('settings.serverSettingsPermDesc')}</span>
					</div>
					<div class="permission-control">
						<span class="permission-locked">
							<span class="lock-icon">🔒</span>
							{tr('settings.adminOnlyLocked')}
						</span>
					</div>
				</div>

				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">🤖 {tr('settings.localRunner')}</span>
						<span class="permission-desc">{tr('settings.localRunnerDesc')}</span>
					</div>
					<div class="permission-control">
						<Switch
							name="localRunnerEnabled"
							bind:checked={localRunnerEnabled}
							label={localRunnerEnabled
								? tr('common.enabled')
								: tr('common.disabled')}
							onchange={autoSave}
						/>
					</div>
				</div>

				<div class="permission-row">
					<div class="permission-info">
						<span class="permission-label">👥 {tr('settings.allowedUserIds')}</span>
						<span class="permission-desc">{tr('settings.allowedUserIdsDesc')}</span>
					</div>
					<div class="permission-control">
						<textarea
							name="localRunnerAllowedUsers"
							class="form-textarea"
							rows="4"
							bind:value={localRunnerAllowedUsers}
							onchange={autoSave}
							placeholder="123456789012345678\n234567890123456789"></textarea>
					</div>
				</div>
			</div>
		</section>

		<div class="settings-column">
			<!-- Announcements -->
			<section class="settings-section">
				<h2>
					<span class="section-icon">📣</span>
					{tr('settings.announcements')}
				</h2>

				<div class="settings-card">
					<div class="setting-row">
						<div class="setting-info">
							<span class="setting-label">{tr('settings.announcementChannel')}</span>
							<span class="setting-desc"
								>{tr('settings.announcementChannelDesc')}</span
							>
						</div>
						<div class="setting-control">
							<ChannelSelector
								guildId={data.serverId}
								bind:value={announcementChannelId}
								name="announcementChannelId"
								placeholder={tr('settings.selectChannel')}
								onchange={autoSave}
							/>
						</div>
					</div>
				</div>
			</section>

			<!-- Logging Settings -->
			<section class="settings-section">
				<h2>
					<span class="section-icon">📊</span>
					{tr('settings.logging')}
				</h2>

				<div class="settings-card">
					<div class="setting-row">
						<div class="setting-info">
							<span class="setting-label">{tr('adash.loggingChannel')}</span>
							<span class="setting-desc">{tr('settings.loggingChannelDesc')}</span>
						</div>
						<div class="setting-control">
							<ChannelSelector
								guildId={data.serverId}
								bind:value={loggingChannelId}
								name="loggingChannelId"
								placeholder={tr('settings.selectChannel')}
								onchange={autoSave}
							/>
						</div>
					</div>
				</div>

				{#if loggingChannelId}
					<div class="settings-card log-categories-card">
						<div class="setting-info">
							<span class="setting-label">{tr('settings.eventCategories')}</span>
							<span class="setting-desc">{tr('settings.eventCategoriesDesc')}</span>
						</div>
						<div class="category-toggles-grid">
							{#each Object.entries(EVENT_CATEGORIES) as [key, category]}
								<button
									type="button"
									class="category-toggle"
									class:excluded={excludedCategories.includes(key)}
									onclick={() => toggleCategory(key)}
									title={category.description}
								>
									<span class="category-toggle-icon">{category.icon}</span>
									<span class="category-toggle-name">{category.name}</span>
									<span class="category-toggle-status"
										>{excludedCategories.includes(key)
											? tr('runners.off')
											: tr('runners.on')}</span
									>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				{#if loggingChannelId}
					<div class="settings-card embed-colors-card">
						<div class="embed-colors-header">
							<div class="setting-info">
								<span class="setting-label">{tr('settings.embedColors')}</span>
								<span class="setting-desc">{tr('settings.embedColorsDesc')}</span>
							</div>
							<button
								type="button"
								class="btn btn-sm btn-secondary"
								onclick={resetAllEmbedColors}
							>
								{tr('settings.resetAll')}
							</button>
						</div>
						<div class="embed-colors-grid">
							{#each Object.entries(EVENT_CATEGORIES) as [key, category]}
								<div class="embed-color-item">
									<div
										class="embed-color-preview"
										style="background-color: {logEmbedColors[key] ||
											defaultEmbedColors[key] ||
											'#95a5a6'}"
									></div>
									<div class="embed-color-info">
										<span class="embed-color-icon">{category.icon}</span>
										<span class="embed-color-name">{category.name}</span>
									</div>
									<div class="embed-color-controls">
										<input
											type="color"
											value={logEmbedColors[key] ||
												defaultEmbedColors[key] ||
												'#95a5a6'}
											oninput={(e) => {
												logEmbedColors[key] = (
													e.target as HTMLInputElement
												).value;
											}}
											onchange={autoSave}
											class="color-picker"
										/>
										{#if logEmbedColors[key] !== defaultEmbedColors[key]}
											<button
												type="button"
												class="btn-icon btn-reset-color"
												onclick={() => resetEmbedColor(key)}
												title={tr('settings.resetToDefault')}
											>
												↩
											</button>
										{/if}
									</div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
				<input type="hidden" name="logEmbedColors" value={logEmbedColorsJson} />
				<input type="hidden" name="excludedCategories" value={excludedCategoriesJson} />
			</section>
		</div>

		<div class="settings-column">
			<section class="settings-section">
				<h2>
					<span class="section-icon">🎨</span>
					{tr('settings.customBranding')}
				</h2>
				<p class="section-desc">{tr('settings.brandingDesc')}</p>

				<div class="settings-grid">
					<div class="settings-card">
						<label for="brandingDisplayName" class="setting-label"
							>{tr('settings.displayName')}</label
						>
						<input
							id="brandingDisplayName"
							name="brandingDisplayName"
							class="form-input"
							bind:value={brandingDisplayName}
							maxlength="80"
							onchange={autoSave}
						/>
					</div>
					<div class="settings-card">
						<label for="brandingAccentColor" class="setting-label"
							>{tr('settings.accentColor')}</label
						>
						<input
							id="brandingAccentColor"
							name="brandingAccentColor"
							class="form-input"
							type="color"
							bind:value={brandingAccentColor}
							onchange={autoSave}
						/>
					</div>
					<div class="settings-card">
						<label for="brandingLogoUrl" class="setting-label"
							>{tr('settings.logoUrl')}</label
						>
						<input
							id="brandingLogoUrl"
							name="brandingLogoUrl"
							class="form-input"
							bind:value={brandingLogoUrl}
							placeholder="/logo.webp"
							onchange={autoSave}
						/>
					</div>
					<div class="settings-card">
						<label for="brandingBannerUrl" class="setting-label"
							>{tr('settings.bannerUrl')}</label
						>
						<input
							id="brandingBannerUrl"
							name="brandingBannerUrl"
							class="form-input"
							bind:value={brandingBannerUrl}
							placeholder="/server-admin-dark.webp"
							onchange={autoSave}
						/>
					</div>
				</div>
				<div class="settings-card">
					<label for="brandingTagline" class="setting-label"
						>{tr('settings.publicTagline')}</label
					>
					<input
						id="brandingTagline"
						name="brandingTagline"
						class="form-input"
						bind:value={brandingTagline}
						maxlength="180"
						onchange={autoSave}
					/>
				</div>
			</section>

			<!-- Public listing: edited on its own page -->
			<section class="settings-section" id="listing">
				<h2>
					<span class="section-icon">🪐</span>
					{tr('lst.cardTitle')}
				</h2>
				<a class="listing-link-card" href="/admin/{data.serverId}/listing">
					<div class="listing-link-text">
						<strong>
							{#if data.listingLive}
								<span class="listing-dot live"></span>{tr('lst.cardLive')}
							{:else}
								<span class="listing-dot"></span>{tr('lst.cardOff')}
							{/if}
						</strong>
						<span>{tr('lst.cardDesc')}</span>
					</div>
					<span class="listing-link-go">{tr('lst.cardOpen')} →</span>
				</a>
			</section>

			<!-- Timezone Settings -->
			<section class="settings-section">
				<h2>
					<span class="section-icon">🌐</span>
					{tr('settings.timezone')}
				</h2>

				<div class="settings-card">
					<div class="setting-row">
						<div class="setting-info">
							<label for="timezone" class="setting-label"
								>{tr('settings.displayTimezone')}</label
							>
							<span class="setting-desc">{tr('settings.timezoneDesc')}</span>
							{#if browserTimezone}
								<span class="setting-hint">
									🕐 {tr('settings.yourBrowser')}
									<strong>{browserTimezone}</strong>{#if browserTime}
										— {browserTime}{/if}
								</span>
							{/if}
						</div>
						<div class="setting-control">
							<select
								id="timezone"
								name="timezone"
								bind:value={timezone}
								class="permission-select"
								onchange={autoSave}
							>
								<option value="">🌐 {tr('settings.browserDefault')}</option>
								{#each TIMEZONE_OPTIONS as tz}
									<option value={tz.value}>{tz.label}</option>
								{/each}
							</select>
						</div>
					</div>
				</div>
			</section>
		</div>
	</form>

	<div class="card-grid settings-more">
		<!-- Webhooks Section (outside main form since it has its own forms) -->
		<section class="settings-section webhooks-section">
			<h2>
				<span class="section-icon">🔗</span>
				{tr('settings.webhookEndpoints')}
			</h2>
			<p class="section-desc">{tr('settings.webhooksDesc')}</p>

			<div class="settings-card">
				{#if data.webhooks?.length > 0}
					<div class="webhooks-list">
						{#each data.webhooks as webhook}
							<div class="webhook-item" class:disabled={!webhook.enabled}>
								<div class="webhook-info">
									<div class="webhook-header">
										<span class="webhook-name">{webhook.name}</span>
										<span
											class="webhook-method method-{webhook.method.toLowerCase()}"
											>{webhook.method}</span
										>
										{#if !webhook.enabled}
											<span class="webhook-badge disabled"
												>{tr('common.disabled')}</span
											>
										{/if}
									</div>
									{#if webhook.description}
										<span class="webhook-description"
											>{webhook.description}</span
										>
									{/if}
									<span class="webhook-url">{webhook.url}</span>
								</div>
								<div class="webhook-actions">
									<button
										type="button"
										class="btn btn-small btn-secondary"
										onclick={() => openWebhookModal(webhook)}
									>
										{tr('common.edit')}
									</button>
									{#if deleteConfirmId === webhook.id}
										<form
											method="POST"
											action="?/deleteWebhook"
											use:enhance={() => {
												return async ({ update }) => {
													await update({ invalidateAll: true });
													deleteConfirmId = null;
												};
											}}
										>
											<input
												type="hidden"
												name="webhookId"
												value={webhook.id}
											/>
											<button type="submit" class="btn btn-small btn-danger">
												{tr('settings.confirm')}
											</button>
											<button
												type="button"
												class="btn btn-small btn-secondary"
												onclick={() => (deleteConfirmId = null)}
											>
												{tr('common.cancel')}
											</button>
										</form>
									{:else}
										<button
											type="button"
											class="btn btn-small btn-danger-outline"
											onclick={() => (deleteConfirmId = webhook.id)}
										>
											{tr('common.delete')}
										</button>
									{/if}
								</div>
							</div>
						{/each}
					</div>
				{:else}
					<div class="empty-state">
						<span class="empty-icon">🔗</span>
						<p>{tr('settings.noWebhooks')}</p>
						<span class="empty-hint">{tr('settings.noWebhooksHint')}</span>
					</div>
				{/if}

				<div class="webhooks-footer">
					<button
						type="button"
						class="btn btn-secondary"
						onclick={() => openWebhookModal()}
					>
						<span class="btn-icon">➕</span>
						{tr('settings.addWebhook')}
					</button>
				</div>
			</div>
		</section>

		<!-- Webhook Modal -->
		{#if showWebhookModal}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<div
				class="modal-overlay"
				onclick={closeWebhookModal}
				role="dialog"
				aria-modal="true"
				aria-labelledby="webhook-modal-title"
				tabindex="-1"
			>
				<div class="modal" role="presentation" onclick={(e) => e.stopPropagation()}>
					<div class="modal-header">
						<h3 id="webhook-modal-title">
							{editingWebhook
								? tr('settings.editWebhook')
								: tr('settings.addWebhook')}
						</h3>
						<button type="button" class="modal-close" onclick={closeWebhookModal}
							>×</button
						>
					</div>

					<form
						method="POST"
						action={editingWebhook ? '?/updateWebhook' : '?/createWebhook'}
						use:enhance={() => {
							webhookSaving = true;
							return async ({ update, result }) => {
								await update({ invalidateAll: true });
								webhookSaving = false;
								if (result.type === 'success' || result.type === 'redirect') {
									closeWebhookModal();
								}
							};
						}}
					>
						{#if editingWebhook}
							<input type="hidden" name="webhookId" value={editingWebhook.id} />
						{/if}

						<div class="modal-body">
							<div class="form-group">
								<label for="webhookName" class="form-label"
									>{tr('apik.name')} *</label
								>
								<input
									type="text"
									id="webhookName"
									name="webhookName"
									bind:value={webhookName}
									class="form-input"
									placeholder={tr('settings.webhookNamePlaceholder')}
									required
								/>
								<span class="form-hint">{tr('settings.webhookNameHint')}</span>
							</div>

							<div class="form-group">
								<label for="webhookDescription" class="form-label"
									>{tr('apik.description')}</label
								>
								<input
									type="text"
									id="webhookDescription"
									name="webhookDescription"
									bind:value={webhookDescription}
									class="form-input"
									placeholder={tr('settings.webhookDescPlaceholder')}
								/>
							</div>

							<div class="form-group">
								<label for="webhookUrl" class="form-label"
									>{tr('settings.url')} *</label
								>
								<input
									type="url"
									id="webhookUrl"
									name="webhookUrl"
									bind:value={webhookUrl}
									class="form-input"
									placeholder="https://example.com/webhook"
									required
								/>
								<span class="form-hint">{tr('settings.webhookUrlHint')}</span>
							</div>

							<div class="form-group">
								<label for="webhookMethod" class="form-label"
									>{tr('settings.httpMethod')}</label
								>
								<select
									id="webhookMethod"
									name="webhookMethod"
									bind:value={webhookMethod}
									class="form-select"
								>
									{#each data.httpMethods as method}
										<option value={method}>{method}</option>
									{/each}
								</select>
							</div>

							<div class="form-group">
								<label for="webhookHeaders" class="form-label"
									>{tr('settings.customHeaders')}</label
								>
								<textarea
									id="webhookHeaders"
									name="webhookHeaders"
									bind:value={webhookHeaders}
									class="form-textarea"
									rows="3"
									placeholder="Authorization: Bearer token&#10;X-Custom-Header: value"
								></textarea>
								<span class="form-hint">{tr('settings.headersHint')}</span>
							</div>

							{#if editingWebhook}
								<div class="form-group form-group-inline">
									<span class="form-label">{tr('settings.status')}</span>
									<Switch
										name="webhookEnabled"
										bind:checked={webhookEnabled}
										label={webhookEnabled
											? tr('common.enabled')
											: tr('common.disabled')}
									/>
								</div>
							{/if}
						</div>

						<div class="modal-footer">
							<button
								type="button"
								class="btn btn-secondary"
								onclick={closeWebhookModal}
							>
								{tr('common.cancel')}
							</button>
							<button type="submit" class="btn btn-primary" disabled={webhookSaving}>
								{#if webhookSaving}
									<span class="spinner"></span>
									{tr('runners.saving')}
								{:else}
									{editingWebhook
										? tr('settings.updateWebhook')
										: tr('settings.createWebhook')}
								{/if}
							</button>
						</div>
					</form>
				</div>
			</div>
		{/if}

		<section class="api-keys-section">
			<h2>
				<span class="section-icon">🔑</span>
				{tr('apik.title')}
			</h2>
			<p class="section-desc">{tr('settings.apiKeysDesc')}</p>
			<a href="/admin/{data.serverId}/api-keys" class="btn btn-secondary">
				<span class="btn-icon">🔑</span>
				{tr('settings.manageApiKeys')}
			</a>
		</section>

		<section class="api-keys-section">
			<h2>
				<span class="section-icon">📨</span>
				Incoming webhooks
			</h2>
			<p class="section-desc">
				Give an outside service a URL that fires your automations. Make as many as you need.
			</p>
			<a href="/admin/{data.serverId}/webhooks" class="btn btn-secondary">
				<span class="btn-icon">📨</span>
				Manage incoming webhooks
			</a>
		</section>

		<section class="api-keys-section">
			<h2>
				<span class="section-icon">🪪</span>
				Bot name and image
			</h2>
			<p class="section-desc">
				Let the bot use its own name and picture on this server. Defaults to your server's
				name and icon.
			</p>
			<a href="/admin/{data.serverId}/bot-identity" class="btn btn-secondary">
				<span class="btn-icon">🪪</span>
				Set the bot's name and image
			</a>
		</section>

		<section class="api-keys-section">
			<h2>
				<span class="section-icon">📈</span>
				Stock charts
			</h2>
			<p class="section-desc">
				Style the /chart command's charts. They pick up your server's colors on their own.
			</p>
			<a href="/admin/{data.serverId}/stock" class="btn btn-secondary">
				<span class="btn-icon">📈</span>
				Set up stock charts
			</a>
		</section>

		<section class="api-keys-section">
			<h2>
				<span class="section-icon">🧹</span>
				Voice chat cleanup
			</h2>
			<p class="section-desc">
				Delete what a person posted in a voice channel's chat when they leave the channel.
			</p>
			<a href="/admin/{data.serverId}/voice-chat" class="btn btn-secondary">
				<span class="btn-icon">🧹</span>
				Set up voice chat cleanup
			</a>
		</section>

		<!-- Danger zone: delete the server and its data, on its own page -->
		{#if data.isServerOwner}
			<section class="settings-section span-all" id="delete-server">
				<h2>
					<span class="section-icon">⚠️</span>
					Delete this server
				</h2>
				<a class="listing-link-card danger-link" href="/admin/{data.serverId}/delete">
					<div class="listing-link-text">
						<strong>Delete the server and all its data</strong>
						<span
							>Removes everything SpaceBot holds about this server, and SpaceBot
							leaves it.</span
						>
					</div>
					<span class="listing-link-go">Open →</span>
				</a>
			</section>
		{/if}
	</div>
</div>

<style>
	/* Three columns on a wide screen, fewer as it narrows. Sections hold dropdowns,
	   so this is a grid and not CSS columns. */
	.settings-columns,
	.settings-more {
		--card-min: 26rem;
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(var(--card-min), 100%), 1fr));
		gap: var(--space-4);
		align-items: start;
	}

	.settings-column,
	.settings-columns > * {
		min-width: 0;
	}

	.settings-more {
		--card-min: 24rem;
		grid-template-columns: repeat(auto-fill, minmax(min(var(--card-min), 100%), 1fr));
	}

	.settings-more > section {
		margin: 0;
		min-width: 0;
	}

	/* Header */
	.page-header {
		margin-bottom: 2rem;
	}

	.back-link {
		display: inline-block;
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.875rem;
		margin-bottom: 1rem;
		transition: color 0.2s;
	}

	.back-link:hover {
		color: var(--color-text);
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
		font-size: 1.25rem;
	}

	.header-desc {
		color: var(--color-text-muted);
		margin: 0.5rem 0 0;
	}

	/* Sections */
	.settings-section {
		margin-bottom: 2rem;
	}

	.settings-section h2 {
		font-size: 1.1rem;
		font-weight: 600;
		margin: 0 0 1rem;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-text);
	}

	.section-icon {
		font-size: 1rem;
	}

	.section-desc {
		color: var(--color-text-muted);
		font-size: 0.875rem;
		margin: -0.5rem 0 1rem;
		line-height: 1.5;
	}

	/* The <strong> comes from TrustedHtml, so the scoped selector must be :global. */
	.section-desc :global(strong) {
		color: var(--color-text);
	}

	/* Important Badge */
	.important-badge {
		font-size: 0.65rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		padding: 0.25rem 0.5rem;
		background: rgba(88, 101, 242, 0.15);
		color: var(--color-primary);
		border-radius: var(--radius-sm);
		margin-left: auto;
	}

	.permission-note {
		margin: var(--space-4) 0 var(--space-2);
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}

	/* Permissions Section */
	.permissions-section .settings-card {
		border-color: var(--color-primary);
		border-width: 2px;
	}

	.permission-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem;
		border-bottom: 1px solid var(--color-border);
		transition: background 0.2s;
	}

	.permission-row:last-child {
		border-bottom: none;
	}

	.permission-row:hover:not(.locked) {
		background: var(--color-surface-hover);
	}

	.permission-row.locked {
		opacity: 0.7;
		background: var(--color-surface-elevated);
	}

	.permission-info {
		flex: 1 1 12rem;
		min-width: 0;
	}

	.permission-label {
		display: block;
		font-weight: 600;
		color: var(--color-text);
		font-size: 0.95rem;
		margin-bottom: 0.25rem;
	}

	.permission-desc {
		display: block;
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}

	.permission-roles {
		margin-top: 0.5rem;
	}

	.permission-control {
		flex-shrink: 0;
	}

	.permission-select {
		padding: 0.5rem 2rem 0.5rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		color: var(--color-text);
		font-size: 0.875rem;
		cursor: pointer;
		min-width: 160px;
		appearance: none;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%23888' d='M6 8L1 3h10z'/%3E%3C/svg%3E");
		background-repeat: no-repeat;
		background-position: right 0.65rem center;
	}

	.permission-select:focus {
		outline: none;
		border-color: var(--color-primary);
	}

	.permission-select:hover {
		border-color: var(--color-primary);
	}

	.permission-locked {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.lock-icon {
		font-size: 0.9rem;
	}

	.settings-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
	}

	@media (min-width: 640px) {
		.settings-card {
			padding: 1.25rem;
		}
	}

	/* Setting Rows */
	.setting-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.75rem 0;
		border-bottom: 1px solid var(--color-border);
	}

	.setting-row:last-child {
		border-bottom: none;
	}

	.setting-row.column {
		flex-direction: column;
		align-items: stretch;
	}

	.setting-info {
		flex: 1 1 12rem;
		min-width: 0;
	}

	.setting-label {
		display: block;
		font-weight: 500;
		color: var(--color-text);
		font-size: 0.9rem;
		margin-bottom: 0.125rem;
	}

	.setting-desc {
		display: block;
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}

	.setting-hint {
		display: block;
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		margin-top: 0.5rem;
	}

	.setting-control {
		flex-shrink: 0;
		min-width: 200px;
	}

	.setting-textarea {
		width: 100%;
		padding: 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		color: var(--color-text);
		font-size: 0.875rem;
		font-family: inherit;
		resize: vertical;
		margin-top: 0.5rem;
		transition: border-color 0.2s;
	}

	.setting-textarea:focus {
		outline: none;
		border-color: var(--color-primary);
	}

	/* Webhooks Section */
	.webhooks-section .webhook-item {
		flex-wrap: wrap;
	}

	.webhooks-list {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.webhook-item {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
		padding: 1rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		transition: border-color 0.2s;
	}

	.webhook-item:hover {
		border-color: var(--color-primary);
	}

	.webhook-item.disabled {
		opacity: 0.6;
	}

	.webhook-info {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.webhook-header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.webhook-name {
		font-weight: 600;
		color: var(--color-text);
	}

	.webhook-method {
		font-size: 0.7rem;
		font-weight: 600;
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-sm);
		text-transform: uppercase;
	}

	.method-get {
		background: #28a745;
		color: white;
	}
	.method-post {
		background: #007bff;
		color: white;
	}
	.method-put {
		background: #fd7e14;
		color: white;
	}
	.method-patch {
		background: #6f42c1;
		color: white;
	}
	.method-delete {
		background: #dc3545;
		color: white;
	}

	.webhook-badge {
		font-size: 0.7rem;
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-sm);
		background: var(--color-surface);
		color: var(--color-text-muted);
	}

	.webhook-badge.disabled {
		background: rgba(220, 53, 69, 0.15);
		color: var(--color-danger, #dc3545);
	}

	.webhook-description {
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.webhook-url {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		font-family: monospace;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.webhook-actions {
		display: flex;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.webhook-actions form {
		display: flex;
		gap: 0.5rem;
	}

	.webhooks-footer {
		margin-top: 1rem;
		padding-top: 1rem;
		border-top: 1px solid var(--color-border);
	}

	/* Empty State */
	.empty-state {
		text-align: center;
		padding: 2rem;
		color: var(--color-text-muted);
	}

	.empty-icon {
		font-size: 2.5rem;
		display: block;
		margin-bottom: 0.5rem;
		opacity: 0.5;
	}

	.empty-state p {
		margin: 0;
		font-weight: 500;
		color: var(--color-text);
	}

	.empty-hint {
		font-size: 0.85rem;
		display: block;
		margin-top: 0.25rem;
	}

	/* Modal */
	.modal-overlay {
		position: fixed;
		top: 0;
		left: 0;
		right: 0;
		bottom: 0;
		background: var(--color-overlay-scrim);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 1000;
		padding: 1rem;
	}

	.modal {
		background: var(--color-surface);
		border-radius: var(--radius-lg);
		width: 100%;
		max-width: 500px;
		max-height: 90vh;
		overflow-y: auto;
		box-shadow: 0 20px 40px rgba(0, 0, 0, 0.3);
	}

	.modal-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 1rem 1.25rem;
		border-bottom: 1px solid var(--color-border);
	}

	.modal-header h3 {
		margin: 0;
		font-size: 1.1rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.modal-close {
		background: none;
		border: none;
		font-size: 1.5rem;
		color: var(--color-text-muted);
		cursor: pointer;
		padding: 0;
		line-height: 1;
		transition: color 0.2s;
	}

	.modal-close:hover {
		color: var(--color-text);
	}

	.modal-body {
		padding: 1.25rem;
	}

	.modal-footer {
		display: flex;
		justify-content: flex-end;
		gap: 0.75rem;
		padding: 1rem 1.25rem;
		border-top: 1px solid var(--color-border);
	}

	/* Form Elements */
	.form-group {
		margin-bottom: 1rem;
	}

	.form-group:last-child {
		margin-bottom: 0;
	}

	.form-label {
		display: block;
		font-weight: 500;
		font-size: 0.875rem;
		color: var(--color-text);
		margin-bottom: 0.5rem;
	}

	.form-input,
	.form-select,
	.form-textarea {
		width: 100%;
		padding: 0.75rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-elevated);
		color: var(--color-text);
		font-size: 0.875rem;
		font-family: inherit;
		transition: border-color 0.2s;
	}

	.form-input:focus,
	.form-select:focus,
	.form-textarea:focus {
		outline: none;
		border-color: var(--color-primary);
	}

	.form-textarea {
		resize: vertical;
		min-height: 80px;
	}

	.form-hint {
		display: block;
		font-size: 0.75rem;
		color: var(--color-text-muted);
		margin-top: 0.25rem;
	}

	/* Spinner */
	.spinner {
		width: 16px;
		height: 16px;
		border: 2px solid var(--color-fixed-border-spinner);
		border-top-color: var(--color-fixed-text-bright);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	.settings-grid {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		margin-bottom: var(--space-2);
	}

	/* API Keys Section */
	.api-keys-section {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: var(--space-4);
	}

	.api-keys-section h2 {
		font-size: 1.25rem;
		font-weight: 600;
		margin: 0 0 0.5rem;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-text);
	}

	.api-keys-section .section-desc {
		color: var(--color-text-muted);
		font-size: 0.875rem;
		margin: 0 0 1rem;
	}

	/* Embed Colors */
	.embed-colors-card {
		margin-top: 0.75rem;
	}

	/* Log Categories */
	.log-categories-card {
		margin-top: 0.75rem;
	}

	.log-categories-card .setting-info {
		margin-bottom: 0.75rem;
	}

	.category-toggles-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
		gap: 0.5rem;
	}

	.category-toggle {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
		transition: all 0.2s;
		color: var(--color-text);
		font-family: inherit;
		font-size: 0.8rem;
	}

	.category-toggle:hover {
		border-color: var(--color-primary);
	}

	.category-toggle.excluded {
		opacity: 0.5;
		background: var(--color-surface);
	}

	.category-toggle-icon {
		font-size: 0.875rem;
		flex-shrink: 0;
	}

	.category-toggle-name {
		flex: 1;
		text-align: left;
		font-weight: 500;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.category-toggle-status {
		font-size: 0.65rem;
		font-weight: 600;
		text-transform: uppercase;
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-sm);
		flex-shrink: 0;
	}

	.category-toggle:not(.excluded) .category-toggle-status {
		background: rgba(46, 204, 113, 0.15);
		color: #2ecc71;
	}

	.category-toggle.excluded .category-toggle-status {
		background: rgba(231, 76, 60, 0.15);
		color: #e74c3c;
	}

	.embed-colors-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		margin-bottom: 1rem;
	}

	.embed-colors-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
		gap: 0.5rem;
	}

	.embed-color-item {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		transition: border-color 0.2s;
	}

	.embed-color-item:hover {
		border-color: var(--color-primary);
	}

	.embed-color-preview {
		width: 4px;
		height: 32px;
		border-radius: 2px;
		flex-shrink: 0;
	}

	.embed-color-info {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex: 1;
		min-width: 0;
	}

	.embed-color-icon {
		font-size: 0.875rem;
		flex-shrink: 0;
	}

	.embed-color-name {
		font-size: 0.8rem;
		font-weight: 500;
		color: var(--color-text);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.embed-color-controls {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		flex-shrink: 0;
	}

	.color-picker {
		width: 28px;
		height: 28px;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		padding: 1px;
		cursor: pointer;
		background: transparent;
	}

	.color-picker::-webkit-color-swatch-wrapper {
		padding: 0;
	}

	.color-picker::-webkit-color-swatch {
		border: none;
		border-radius: 3px;
	}

	.btn-reset-color {
		background: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		color: var(--color-text-muted);
		cursor: pointer;
		padding: 0.25rem 0.25rem;
		font-size: 0.75rem;
		line-height: 1;
		transition:
			color 0.2s,
			border-color 0.2s;
	}

	.btn-reset-color:hover {
		color: var(--color-text);
		border-color: var(--color-primary);
	}

	.btn-sm {
		font-size: 0.75rem;
		padding: 0.25rem 0.75rem;
	}

	/* Public listing link card */
	.listing-link-card {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem 1.25rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: var(--color-surface);
		color: var(--color-text);
		text-decoration: none;
	}

	.listing-link-card:hover {
		border-color: var(--color-primary);
	}

	.listing-link-text {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.listing-link-text strong {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.95rem;
		color: var(--color-text);
	}

	.listing-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-text-muted);
	}

	.listing-dot.live {
		background: var(--color-success);
	}

	.danger-link {
		border-color: var(--color-danger);
	}

	.listing-link-go {
		color: var(--color-primary);
		font-size: 0.88rem;
		white-space: nowrap;
	}
</style>
