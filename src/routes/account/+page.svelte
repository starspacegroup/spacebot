<script lang="ts">
	import ThemeToggle from '$lib/components/ThemeToggle.svelte';
	import { getAvatarUrl } from '$lib/utils/avatar.js';
	import { getTranslator, getLocale } from '$lib/i18n.js';

	const tr = getTranslator();
	const dateLocale = getLocale() === 'es' ? 'es-ES' : 'en-US';

	const { data } = $props();

	// Active section for navigation
	let activeSection = $state('profile');

	const dbUser = $derived(data.dbUser);
	const user = $derived(data.user);
	const serverUsage = $derived(data.serverUsage || []);
	const aiJobSummary = $derived(
		data.aiJobSummary || {
			total: 0,
			pending: 0,
			running: 0,
			completed: 0,
			failed_terminal: 0,
			canceled: 0,
			latest: null,
		}
	);

	function formatDate(dateStr) {
		if (!dateStr) return tr('account.na');
		return new Date(dateStr).toLocaleDateString(dateLocale, {
			year: 'numeric',
			month: 'long',
			day: 'numeric',
		});
	}

	function formatDateTime(dateStr) {
		if (!dateStr) return tr('account.na');
		return new Date(dateStr).toLocaleDateString(dateLocale, {
			year: 'numeric',
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
		});
	}

	function formatAIJobStatus(status) {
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

	function scrollToSection(section) {
		activeSection = section;
		const el = document.getElementById(`section-${section}`);
		if (el) {
			el.scrollIntoView({ behavior: 'smooth', block: 'start' });
		}
	}
</script>

<svelte:head>
	<title>{tr('account.metaTitle')}</title>
</svelte:head>

<div class="account-page app-page card-columns">
	<header class="page-header span-all">
		<a
			href={data.selectedGuildId ? `/admin/${data.selectedGuildId}` : '/admin'}
			class="back-link">{tr('account.backToDashboard')}</a
		>
		<div class="header-content">
			<h1>
				<span class="header-icon">👤</span>
				{tr('account.title')}
			</h1>
			<p class="header-desc">{tr('account.headerDesc')}</p>
		</div>
	</header>

	<!-- Section Navigation -->
	<nav class="section-nav span-all">
		<button
			class="section-nav-item"
			class:active={activeSection === 'profile'}
			onclick={() => scrollToSection('profile')}
		>
			<span class="nav-icon">👤</span>
			{tr('account.nav.profile')}
		</button>
		<button
			class="section-nav-item"
			class:active={activeSection === 'billing'}
			onclick={() => scrollToSection('billing')}
		>
			<span class="nav-icon">🧾</span>
			{tr('account.nav.usage')}
		</button>
		<a class="section-nav-item" href="/account/ai-workflows">
			<span class="nav-icon">🧭</span>
			{tr('account.nav.aiWorkflows')}
		</a>
		<a class="section-nav-item" href="/account/runners">
			<span class="nav-icon">🖥️</span>
			{tr('account.nav.localRunner')}
		</a>
		<button
			class="section-nav-item"
			class:active={activeSection === 'settings'}
			onclick={() => scrollToSection('settings')}
		>
			<span class="nav-icon">⚙️</span>
			{tr('account.nav.settings')}
		</button>
	</nav>

	<!-- Profile Section -->
	<section id="section-profile" class="content-section">
		<h2><span class="section-icon">👤</span> {tr('account.profile.heading')}</h2>

		<div class="profile-card">
			<div class="profile-header">
				<img
					src={getAvatarUrl(user.id, user.avatar, user.discriminator)}
					alt="{user.username}'s avatar"
					class="profile-avatar"
				/>
				<div class="profile-identity">
					<h3 class="profile-display-name">{user.globalName || user.username}</h3>
					{#if user.globalName && user.globalName !== user.username}
						<span class="profile-username">@{user.username}</span>
					{/if}
					<span class="profile-id">ID: {user.id}</span>
				</div>
			</div>

			<div class="profile-details">
				<div class="detail-grid">
					{#if dbUser?.email}
						<div class="detail-item">
							<span class="detail-label">{tr('account.profile.email')}</span>
							<span class="detail-value">{dbUser.email}</span>
						</div>
					{/if}
					<div class="detail-item">
						<span class="detail-label">{tr('account.profile.memberSince')}</span>
						<span class="detail-value">{formatDate(dbUser?.created_at)}</span>
					</div>
					<div class="detail-item">
						<span class="detail-label">{tr('account.profile.lastLogin')}</span>
						<span class="detail-value">{formatDate(dbUser?.last_login_at)}</span>
					</div>
					<div class="detail-item">
						<span class="detail-label">{tr('account.profile.loginCount')}</span>
						<span class="detail-value">{dbUser?.login_count || 0}</span>
					</div>
				</div>
			</div>

			{#if data.isSuperAdmin}
				<div class="profile-badge superadmin-badge">
					<span class="badge-icon">👑</span>
					<span>{tr('account.profile.superadmin')}</span>
				</div>
			{/if}
		</div>

		<div class="servers-summary">
			<h3>{tr('account.servers.heading')}</h3>
			<div class="server-stats-row">
				<div class="stat-chip">
					<span class="stat-value">{serverUsage.length}</span>
					<span class="stat-label">{tr('account.total')}</span>
				</div>
			</div>
		</div>

		<div class="autopilot-summary">
			<div class="autopilot-summary-header">
				<h3>{tr('account.autopilot.heading')}</h3>
				<a class="btn btn-outline btn-sm" href="/account/ai-jobs"
					>{tr('account.autopilot.openJobs')}</a
				>
			</div>
			<div class="server-stats-row">
				<div class="stat-chip">
					<span class="stat-value">{aiJobSummary.total}</span>
					<span class="stat-label">{tr('account.total')}</span>
				</div>
				<div class="stat-chip">
					<span class="stat-value">{aiJobSummary.pending + aiJobSummary.running}</span>
					<span class="stat-label">{tr('account.active')}</span>
				</div>
				<div class="stat-chip pro">
					<span class="stat-value">{aiJobSummary.completed}</span>
					<span class="stat-label">{tr('account.completed')}</span>
				</div>
				<div class="stat-chip">
					<span class="stat-value">{aiJobSummary.failed_terminal}</span>
					<span class="stat-label">{tr('account.failed')}</span>
				</div>
			</div>

			{#if aiJobSummary.latest}
				{@const latestState = formatAIJobStatus(aiJobSummary.latest.status)}
				<div class="autopilot-latest">
					<div class="autopilot-latest-main">
						<div class="autopilot-latest-row">
							<strong>{tr('account.autopilot.latestJob')}</strong>
							<span class="status-badge {latestState.cls}">{latestState.label}</span>
						</div>
						<div class="autopilot-latest-meta mono">
							{aiJobSummary.latest.correlationId}
						</div>
						<div class="autopilot-latest-meta">
							{aiJobSummary.latest.requestText?.slice(0, 140)}
						</div>
						<div class="autopilot-latest-meta">
							{tr('account.autopilot.attempts', {
								count: aiJobSummary.latest.attemptCount,
								max: aiJobSummary.latest.maxAttempts,
								date: formatDateTime(aiJobSummary.latest.updatedAt),
							})}
						</div>
					</div>
					<a
						class="btn btn-sm btn-outline"
						href={`/api/ai/jobs/${aiJobSummary.latest.id}`}
						target="_blank"
						rel="noreferrer">{tr('account.autopilot.timelineJson')}</a
					>
				</div>
			{/if}
		</div>
	</section>

	<!-- Billing Section -->
	<section id="section-billing" class="content-section">
		<h2><span class="section-icon">🧾</span> {tr('account.usage.heading')}</h2>
		<p class="section-desc">{tr('account.usage.intro')}</p>
		<p class="section-desc">{tr('account.usage.notLive')}</p>
		{#if serverUsage.length === 0}
			<p>{tr('account.usage.noServers')}</p>
		{:else}
			<ul class="usage-list">
				{#each serverUsage as server (server.guildId)}
					<li>
						<a href="/admin/{server.guildId}/billing">{server.guildName}</a>
						<span>{tr('account.usage.spent')}: {server.spent}</span>
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<!-- Local Runner link card -->
	<a href="/account/runners" class="runner-link-card">
		<div class="runner-link-card-icon">🖥️</div>
		<div class="runner-link-card-body">
			<strong>{tr('account.runnerCard.title')}</strong>
			<span>{tr('account.runnerCard.desc')}</span>
		</div>
		<span class="runner-link-card-arrow">&#8594;</span>
	</a>

	<!-- Settings Section -->
	<section id="section-settings" class="content-section">
		<h2><span class="section-icon">⚙️</span> {tr('account.settings.heading')}</h2>

		<div class="settings-group">
			<div class="setting-item">
				<div class="setting-info">
					<span class="setting-label">{tr('account.settings.theme')}</span>
					<span class="setting-desc">{tr('account.settings.themeDesc')}</span>
				</div>
				<div class="setting-control">
					<ThemeToggle />
				</div>
			</div>
		</div>

		<div class="settings-group">
			<h3>{tr('account.settings.connectedAccount')}</h3>
			<div class="setting-item">
				<div class="setting-info">
					<span class="setting-label">{tr('account.settings.discord')}</span>
					<span class="setting-desc">
						{tr('account.settings.loggedInAs', { username: user.username })}
					</span>
				</div>
				<div class="setting-control">
					<span class="connected-badge">{tr('account.settings.connected')}</span>
				</div>
			</div>
		</div>

		<div class="settings-group danger-zone">
			<h3>{tr('account.settings.session')}</h3>
			<div class="setting-item">
				<div class="setting-info">
					<span class="setting-label">{tr('account.settings.logOut')}</span>
					<span class="setting-desc">{tr('account.settings.logOutDesc')}</span>
				</div>
				<div class="setting-control">
					<a href="/api/auth/logout" class="btn btn-danger btn-sm"
						>{tr('account.settings.logOut')}</a
					>
				</div>
			</div>
		</div>
	</section>
</div>

<style>
	.account-page {
		--card-min: 34rem;
		column-gap: var(--space-8);
	}

	/* Page Header */
	.page-header {
		margin-bottom: 1.5rem;
	}

	.back-link {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.875rem;
		color: var(--color-text-muted);
		text-decoration: none;
		margin-bottom: 0.75rem;
		transition: color var(--transition-fast);
	}

	.back-link:hover {
		color: var(--color-primary);
	}

	.header-content h1 {
		font-size: 1.5rem;
		font-weight: 700;
		color: var(--color-text);
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0;
	}

	.header-icon {
		font-size: 1.25rem;
	}

	.header-desc {
		color: var(--color-text-muted);
		font-size: 0.875rem;
		margin: 0.25rem 0 0;
	}

	/* Section Navigation */
	.section-nav {
		display: flex;
		gap: 0.25rem;
		padding: 0.25rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		margin-bottom: 2rem;
		overflow-x: auto;
		max-width: 40rem;
	}

	.section-nav-item {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		background: transparent;
		border: none;
		border-radius: 6px;
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text-muted);
		cursor: pointer;
		transition: all var(--transition-fast);
		white-space: nowrap;
		text-decoration: none;
	}

	.section-nav-item:hover {
		color: var(--color-text);
		background: var(--color-surface-hover);
	}

	.section-nav-item.active {
		color: var(--color-primary);
		background: var(--color-primary-soft);
		font-weight: 600;
	}

	.nav-icon {
		font-size: 1rem;
	}

	/* Content Sections */
	.content-section {
		margin-bottom: 2.5rem;
		scroll-margin-top: 5rem;
	}

	.content-section h2 {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--color-text);
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0 0 1rem;
		padding-bottom: 0.75rem;
		border-bottom: 1px solid var(--color-border);
	}

	.section-icon {
		font-size: 1rem;
	}

	/* Profile Section */
	.profile-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 1.25rem;
		position: relative;
	}

	.profile-header {
		display: flex;
		align-items: center;
		gap: 1rem;
		margin-bottom: 1rem;
	}

	.profile-avatar {
		width: 72px;
		height: 72px;
		border-radius: 50%;
		object-fit: cover;
		border: 3px solid var(--color-primary-soft);
	}

	.profile-identity {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.profile-display-name {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--color-text);
		margin: 0;
	}

	.profile-username {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}

	.profile-id {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		font-family: monospace;
	}

	.detail-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
		gap: 0.75rem;
	}

	.detail-item {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.detail-label {
		font-size: 0.75rem;
		font-weight: 500;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}

	.detail-value {
		font-size: 0.875rem;
		color: var(--color-text);
		font-weight: 500;
	}

	.profile-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		margin-top: 1rem;
		padding: 0.5rem 0.75rem;
		border-radius: var(--radius-full);
		font-size: 0.8125rem;
		font-weight: 600;
	}

	.superadmin-badge {
		background: linear-gradient(135deg, hsla(35, 90%, 55%, 0.15), hsla(45, 95%, 60%, 0.15));
		color: hsl(35, 80%, 45%);
		border: 1px solid hsla(35, 80%, 55%, 0.3);
	}

	:global([data-theme='dark']) .superadmin-badge {
		color: hsl(40, 90%, 65%);
	}

	.badge-icon {
		font-size: 0.875rem;
	}

	/* Server summary */
	.servers-summary {
		margin-top: 1.25rem;
	}

	.servers-summary h3 {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
		margin: 0 0 0.75rem;
	}

	.autopilot-summary {
		margin-top: 1.25rem;
		padding: 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
	}

	.autopilot-summary-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		margin-bottom: 0.75rem;
	}

	.autopilot-summary-header h3 {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
		margin: 0;
	}

	.autopilot-latest {
		margin-top: 0.75rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-border);
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
	}

	.autopilot-latest-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.autopilot-latest-meta {
		font-size: 0.8rem;
		color: var(--color-text-muted);
		margin-top: 0.25rem;
		line-height: 1.35;
	}

	.server-stats-row {
		display: flex;
		gap: 0.75rem;
	}

	.stat-chip {
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 0.75rem 1.25rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		min-width: 80px;
	}

	.stat-chip.pro {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}

	.stat-value {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--color-text);
	}

	.stat-label {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}

	/* Billing Section */

	/* Server Plan Cards */

	.status-badge {
		padding: 0.125rem 0.5rem;
		border-radius: var(--radius-full);
		font-size: 0.6875rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}

	.badge-success {
		background: hsla(142, 71%, 45%, 0.12);
		color: var(--color-success);
	}

	.badge-warning {
		background: hsla(38, 92%, 50%, 0.12);
		color: var(--color-warning);
	}

	.badge-danger {
		background: hsla(0, 84%, 60%, 0.12);
		color: var(--color-danger);
	}

	.badge-info {
		background: hsla(217, 91%, 60%, 0.12);
		color: var(--color-info);
	}

	.badge-neutral {
		background: var(--color-surface-hover, hsla(var(--hue), 10%, 50%, 0.1));
		color: var(--color-text-muted);
	}

	/* Payment Methods Section */

	/* Billing History Timeline */

	/* Plan Comparison Table */

	/* Buttons */
	.btn {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 1rem;
		border-radius: var(--radius-sm);
		font-size: 0.875rem;
		font-weight: 500;
		cursor: pointer;
		text-decoration: none;
		border: none;
		transition: all var(--transition-fast);
	}

	.btn-sm {
		padding: 0.5rem 0.75rem;
		font-size: 0.8125rem;
	}

	.btn-danger {
		background: var(--color-danger);
		color: white;
	}

	.btn-danger:hover {
		opacity: 0.9;
	}

	/* Settings Section */
	.settings-group {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.25rem 0;
		margin-bottom: 1rem;
	}

	.settings-group h3 {
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-text-muted);
		text-transform: uppercase;
		letter-spacing: 0.03em;
		margin: 0;
		padding: 0.75rem 1.25rem 0.25rem;
	}

	.settings-group.danger-zone {
		border-color: hsla(0, 84%, 60%, 0.3);
	}

	.setting-item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 1rem 1.25rem;
	}

	.setting-info {
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
		min-width: 0;
	}

	.setting-label {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.setting-desc {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
		line-height: 1.4;
	}

	.setting-control {
		flex-shrink: 0;
	}

	.connected-badge {
		display: inline-flex;
		align-items: center;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-full);
		font-size: 0.75rem;
		font-weight: 600;
		background: hsla(142, 71%, 45%, 0.12);
		color: var(--color-success);
	}

	/* Responsive */
	@media (max-width: 640px) {
		.account-page {
			padding: 1rem 0.75rem 2rem;
		}

		.header-content h1 {
			font-size: 1.25rem;
		}

		.profile-header {
			flex-direction: column;
			text-align: center;
		}

		.profile-identity {
			align-items: center;
		}

		.server-stats-row {
			flex-wrap: wrap;
		}

		.stat-chip {
			flex: 1;
			min-width: 70px;
		}

		.setting-item {
			flex-direction: column;
			align-items: flex-start;
			gap: 0.75rem;
		}

		.detail-grid {
			grid-template-columns: 1fr 1fr;
		}
	}

	/* Local Runner link card */
	.runner-link-card {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 1rem 1.25rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		text-decoration: none;
		color: var(--color-text);
		transition:
			border-color var(--transition-fast),
			background var(--transition-fast);
		margin-bottom: 2rem;
	}

	.runner-link-card:hover {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}

	.runner-link-card-icon {
		font-size: 1.75rem;
		flex-shrink: 0;
	}

	.runner-link-card-body {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.runner-link-card-body strong {
		font-size: 0.9375rem;
		font-weight: 600;
	}

	.runner-link-card-body span {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
	}

	.runner-link-card-arrow {
		font-size: 1.125rem;
		color: var(--color-text-muted);
		flex-shrink: 0;
	}

	/* Generic input used in inline forms */

	.usage-list {
		list-style: none;
		padding: 0;
		margin: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-2, 0.5rem);
	}
	.usage-list li {
		display: flex;
		justify-content: space-between;
		gap: var(--space-3, 0.75rem);
	}
</style>
