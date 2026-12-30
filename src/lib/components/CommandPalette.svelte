<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { theme } from '$lib/theme.svelte.js';
	import { commandPalette } from '$lib/command-palette.svelte.js';
	import { getTranslator } from '$lib/i18n.js';
	import { loginPath, returnTargetFor } from '$lib/sign-in-return.js';
	import { onMount, tick } from 'svelte';

	const tr = getTranslator();

	/** @type {{ isLoggedIn?: boolean, user?: any, adminGuilds?: any[], selectedGuildId?: string|null, isSuperAdmin?: boolean }} */
	const {
		isLoggedIn = false,
		user: _user = null,
		adminGuilds = [],
		selectedGuildId = null,
		isSuperAdmin = false,
	} = $props();

	let isOpen = $state(false);
	let query = $state('');
	let selectedIndex = $state(0);
	/** @type {HTMLInputElement|null} */
	let inputEl = $state(null);
	/** @type {HTMLElement|null} */
	let listEl = $state(null);

	/**
	 * @typedef {{ id: string, label: string, description?: string, icon: string, iconHtml?: string, badge?: string, disabled?: boolean, group: string, action: () => void, keywords?: string[] }} Command
	 */

	/** Active server ID from current URL or selected guild */
	const activeServerId = $derived(
		page.url.pathname.match(/^\/admin\/(\d{17,20})/)?.[1] ?? selectedGuildId
	);

	const activeGuild = $derived(adminGuilds.find((g) => g.id === activeServerId));

	/** Build the full list of commands depending on context */
	const allCommands = $derived.by(() => {
		/** @type {Command[]} */
		const commands = [];

		// --- Navigation ---
		commands.push({
			id: 'nav-home',
			label: tr('cmd.home.label'),
			description: tr('cmd.home.desc'),
			icon: '🏠',
			group: tr('cmd.group.navigation'),
			action: () => goto('/'),
			keywords: ['landing', 'index', 'start', 'home', 'inicio'],
		});

		commands.push({
			id: 'nav-server-browser',
			label: tr('nav.browseServers'),
			description: tr('browse.subtitle'),
			icon: '🪐',
			group: tr('cmd.group.navigation'),
			action: () => goto('/servers'),
			keywords: ['browse', 'directory', 'discover', 'public', 'servers', 'explorar'],
		});

		if (isLoggedIn) {
			commands.push({
				id: 'nav-dashboard',
				label: tr('cmd.dashboard.label'),
				description: tr('cmd.dashboard.desc'),
				icon: '🚀',
				group: tr('cmd.group.navigation'),
				action: () => goto('/admin'),
				keywords: ['admin', 'servers', 'overview', 'dashboard', 'panel'],
			});
		}

		/** @type {{ label: string, icon: string, iconHtml?: string, path: string, desc: string, keywords: string[], badge?: string, requiresSuperAdmin?: boolean }[]} */
		const serverPages = [
			{
				label: tr('cmd.overview.label'),
				icon: '📊',
				path: '',
				desc: tr('cmd.overview.desc'),
				keywords: ['dashboard', 'home', 'overview', 'stats', 'resumen'],
			},
			{
				label: tr('cmd.automations.label'),
				icon: '⚡',
				path: '/automations',
				desc: tr('cmd.automations.desc'),
				keywords: ['triggers', 'actions', 'events', 'workflow', 'automatizaciones'],
			},
			{
				label: tr('cmd.commands.label'),
				icon: '💬',
				path: '/commands',
				desc: tr('cmd.commands.desc'),
				keywords: ['command', 'slash', 'bot', 'comandos'],
			},
			{
				label: tr('cmd.events.label'),
				icon: '📅',
				path: '/scheduled-server-events',
				desc: tr('cmd.events.desc'),
				keywords: ['calendar', 'events', 'schedule', 'eventos'],
			},
			{
				label: tr('cmd.listing.label'),
				icon: '🪐',
				path: '/listing',
				desc: tr('cmd.listing.desc'),
				keywords: ['listing', 'public', 'browser', 'discover', 'servers', 'listado'],
			},
			{
				label: tr('cmd.integrations.label'),
				icon: '🔌',
				path: '/integrations',
				desc: tr('cmd.integrations.desc'),
				keywords: ['plugins', 'apps', 'connect', 'external', 'integraciones'],
			},
			{
				label: tr('cmd.moderation.label'),
				icon: '🛡️',
				path: '/moderation',
				desc: tr('cmd.moderation.desc'),
				keywords: [
					'ban',
					'bans',
					'warn',
					'warnings',
					'kick',
					'timeout',
					'unban',
					'moderación',
				],
			},
			{
				label: tr('cmd.logs.label'),
				icon: '📋',
				path: '/logs',
				desc: tr('cmd.logs.desc'),
				keywords: ['events', 'history', 'audit', 'activity', 'registros'],
			},
			{
				label: tr('cmd.stats.label'),
				icon: '📈',
				path: '/stats',
				desc: tr('cmd.stats.desc'),
				keywords: ['analytics', 'charts', 'metrics', 'data', 'graphs', 'estadísticas'],
			},
			{
				label: tr('cmd.rooms.label'),
				icon: '🚪',
				path: '/rooms',
				desc: tr('cmd.rooms.desc'),
				keywords: ['rooms', 'voice', 'temporary', 'lobby', 'presets', 'salas'],
			},
			{
				label: tr('cmd.apiKeys.label'),
				icon: '🔑',
				path: '/api-keys',
				desc: tr('cmd.apiKeys.desc'),
				keywords: ['api', 'tokens', 'keys', 'rest', 'access', 'claves'],
			},
			{
				label: 'Stock charts',
				icon: '📈',
				path: '/stock',
				desc: 'Style the /chart command: colors, defaults and server branding',
				keywords: ['stock', 'chart', 'finance', 'ticker', 'colors', 'branding', 'theme'],
			},
			{
				label: 'Voice chat cleanup',
				icon: '🧹',
				path: '/voice-chat',
				desc: "Delete a person's messages in a voice channel chat when they leave",
				keywords: ['voice', 'chat', 'cleanup', 'delete', 'messages', 'leave', 'privacy'],
			},
			{
				label: 'Bot name and image',
				icon: '🪪',
				path: '/bot-identity',
				desc: 'Give the bot its own name and picture on this server',
				keywords: [
					'bot',
					'name',
					'nickname',
					'avatar',
					'image',
					'icon',
					'picture',
					'identity',
				],
			},
			{
				label: 'Incoming webhooks',
				icon: '📨',
				path: '/webhooks',
				desc: 'URLs that outside services call to fire automations',
				keywords: ['webhook', 'webhooks', 'incoming', 'hook', 'callback', 'http'],
			},
			{
				label: tr('cmd.settings.label'),
				icon: '⚙️',
				path: '/settings',
				desc: tr('cmd.settings.desc'),
				keywords: ['config', 'configure', 'preferences', 'ajustes'],
			},
			{
				label: tr('cmd.importExport.label'),
				icon: '📦',
				path: '/import-export',
				desc: tr('cmd.importExport.desc'),
				keywords: ['backup', 'share', 'transfer', 'migrate', 'importar', 'exportar'],
			},
			{
				label: tr('cmd.ai.label'),
				icon: '🤖',
				iconHtml:
					'<img src="/logo.webp" alt="" style="height:1.2em;width:auto;vertical-align:middle;border-radius:4px;" />',
				path: '/chat',
				desc: tr('cmd.ai.desc'),
				keywords: ['chat', 'ai', 'assistant', 'dm', 'message', 'ask', 'help', 'ia'],
				badge: tr('cmd.comingSoon'),
				requiresSuperAdmin: true,
			},
			{
				label: tr('cmd.account.label'),
				icon: '💳',
				path: '/account',
				desc: tr('cmd.account.desc'),
				keywords: ['account', 'usage', 'billing', 'profile', 'cuenta'],
			},
		];

		// Servers with the bot installed, active server first
		const serversWithBot = adminGuilds.filter((g) => g.botIsInServer !== false);
		serversWithBot.sort((a, b) => {
			if (a.id === activeServerId) return -1;
			if (b.id === activeServerId) return 1;
			return 0;
		});
		const hasMultipleServers = serversWithBot.length > 1;

		// For each server with the bot, generate page commands
		// Active server gets its own top-level group; others are nested
		for (const guild of serversWithBot) {
			const isActive = guild.id === activeServerId;
			const groupName = hasMultipleServers
				? isActive
					? guild.name
					: guild.name
				: tr('cmd.group.server');

			for (const pg of serverPages) {
				const isDisabled = Boolean(pg.requiresSuperAdmin && !isSuperAdmin);
				commands.push({
					id: `server-${guild.id}-${pg.path || 'home'}`,
					label: hasMultipleServers ? `${pg.label}` : pg.label,
					description: hasMultipleServers ? `${guild.name} · ${pg.desc}` : pg.desc,
					icon: pg.icon,
					iconHtml: pg.iconHtml,
					badge: pg.badge,
					disabled: isDisabled,
					group: groupName,
					action: () => {
						if (isDisabled) return;
						goto(`/admin/${guild.id}${pg.path}`);
					},
					keywords: [...pg.keywords, guild.name.toLowerCase(), 'server'],
				});
			}
		}

		if (isSuperAdmin) {
			commands.push({
				id: 'nav-superadmin',
				label: tr('cmd.superadmin.label'),
				description: tr('cmd.superadmin.desc'),
				icon: '👑',
				group: tr('cmd.group.navigation'),
				action: () => goto('/admin/superadmin'),
				keywords: ['super', 'admin', 'global', 'system', 'superadmin'],
			});
		}

		// --- Actions ---
		commands.push({
			id: 'action-theme',
			label: theme.isDark ? tr('cmd.themeLight') : tr('cmd.themeDark'),
			description: tr('cmd.themeDesc'),
			icon: theme.isDark ? '☀️' : '🌙',
			group: tr('cmd.group.actions'),
			action: () => theme.toggle(),
			keywords: ['theme', 'dark', 'light', 'mode', 'toggle', 'color', 'tema'],
		});

		if (isLoggedIn) {
			commands.push({
				id: 'action-logout',
				label: tr('cmd.logout.label'),
				description: tr('cmd.logout.desc'),
				icon: '🚪',
				group: tr('cmd.group.actions'),
				action: () => {
					window.location.href = '/api/auth/logout';
				},
				keywords: ['sign out', 'log out', 'exit', 'cerrar sesión'],
			});
		} else {
			commands.push({
				id: 'action-login',
				label: tr('cmd.login.label'),
				description: tr('cmd.login.desc'),
				icon: '🔐',
				iconHtml:
					'<svg width="16" height="16" viewBox="0 0 71 55" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M60.1 4.9A58.5 58.5 0 0 0 45.4.2a.2.2 0 0 0-.2.1 40.8 40.8 0 0 0-1.8 3.7 54 54 0 0 0-16.2 0A37.4 37.4 0 0 0 25.4.3a.2.2 0 0 0-.2-.1A58.4 58.4 0 0 0 10.5 4.9a.2.2 0 0 0-.1.1C1.5 18.7-.9 32.2.3 45.5v.2a58.9 58.9 0 0 0 17.7 9 .2.2 0 0 0 .3-.1 42.1 42.1 0 0 0 3.6-5.9.2.2 0 0 0-.1-.3 38.8 38.8 0 0 1-5.5-2.6.2.2 0 0 1 0-.4c.4-.3.7-.6 1.1-.9a.2.2 0 0 1 .2 0c11.6 5.3 24.2 5.3 35.7 0a.2.2 0 0 1 .2 0l1.1.9a.2.2 0 0 1 0 .4c-1.8 1-3.6 1.9-5.6 2.6a.2.2 0 0 0-.1.3 47.3 47.3 0 0 0 3.7 5.9.2.2 0 0 0 .2.1 58.7 58.7 0 0 0 17.7-9 .2.2 0 0 0 .1-.2c1.4-15-2.3-28.4-9.8-40.1a.2.2 0 0 0-.1-.1ZM23.7 37.3c-3.5 0-6.3-3.2-6.3-7.1s2.8-7.1 6.3-7.1 6.4 3.2 6.3 7.1c0 3.9-2.8 7.1-6.3 7.1Zm23.3 0c-3.5 0-6.3-3.2-6.3-7.1s2.8-7.1 6.3-7.1 6.4 3.2 6.3 7.1c0 3.9-2.7 7.1-6.3 7.1Z"/></svg>',
				group: tr('cmd.group.actions'),
				action: () => goto(loginPath(returnTargetFor(page.url))),
				keywords: ['sign in', 'log in', 'discord', 'auth', 'iniciar sesión'],
			});
		}

		commands.push({
			id: 'nav-pricing',
			label: tr('cmd.pricing.label'),
			description: tr('cmd.pricing.desc'),
			icon: '💰',
			group: tr('cmd.group.navigation'),
			action: () => goto('/#pricing'),
			keywords: ['pricing', 'cost', 'free', 'usage', 'billing', 'precios'],
		});

		commands.push({
			id: 'nav-docs',
			label: tr('cmd.docs.label'),
			description: tr('cmd.docs.desc'),
			icon: '📖',
			group: tr('cmd.group.navigation'),
			action: () => goto('/docs'),
			keywords: [
				'docs',
				'documentation',
				'help',
				'guide',
				'manual',
				'reference',
				'how to',
				'documentación',
			],
		});

		commands.push({
			id: 'action-github',
			label: tr('cmd.github.label'),
			description: tr('cmd.github.desc'),
			icon: '🐙',
			group: tr('cmd.group.actions'),
			action: () => {
				window.open('https://github.com/starspacegroup/spacebot', '_blank');
			},
			keywords: ['github', 'source', 'code', 'repo', 'repository', 'open source'],
		});

		return commands;
	});

	/**
	 * Simple fuzzy match — checks if all query chars appear in order.
	 * Returns a score (lower = better match). -1 means no match.
	 * @param {string} text
	 * @param {string} q
	 * @returns {number}
	 */
	function fuzzyScore(text, q) {
		const lower = text.toLowerCase();
		const ql = q.toLowerCase();
		let ti = 0;
		let score = 0;

		for (let qi = 0; qi < ql.length; qi++) {
			const idx = lower.indexOf(ql[qi], ti);
			if (idx === -1) return -1;
			// Reward consecutive matches and word-start matches
			score += idx - ti;
			if (idx === 0 || lower[idx - 1] === ' ' || lower[idx - 1] === '-') {
				score -= 5; // bonus for word boundary
			}
			ti = idx + 1;
		}
		return score;
	}

	/** Filtered & scored commands based on search query */
	const filteredCommands = $derived.by(() => {
		if (!query.trim()) return allCommands;

		const q = query.trim();

		/** @type {{ command: Command, score: number }[]} */
		const scored = [];

		for (const cmd of allCommands) {
			// Check label, description, and keywords
			const labelScore = fuzzyScore(cmd.label, q);
			const descScore = cmd.description ? fuzzyScore(cmd.description, q) : -1;
			const keywordScores = (cmd.keywords ?? []).map((k) => fuzzyScore(k, q));

			// Exact substring bonus
			const exactLabel = cmd.label.toLowerCase().includes(q.toLowerCase()) ? -100 : 0;
			const exactDesc = cmd.description?.toLowerCase().includes(q.toLowerCase()) ? -50 : 0;

			const allScores = [labelScore, descScore, ...keywordScores].filter((s) => s !== -1);

			if (allScores.length > 0 || exactLabel < 0 || exactDesc < 0) {
				const bestFuzzy = allScores.length > 0 ? Math.min(...allScores) : 100;
				scored.push({ command: cmd, score: bestFuzzy + exactLabel + exactDesc });
			}
		}

		// Sort within each group, but preserve group ordering
		// Group by group name first
		/** @type {Map<string, typeof scored>} */
		const byGroup = new Map();
		for (const item of scored) {
			if (!byGroup.has(item.command.group)) byGroup.set(item.command.group, []);
			byGroup.get(item.command.group)?.push(item);
		}
		// Sort within each group by score
		for (const items of byGroup.values()) {
			items.sort((a, b) => a.score - b.score);
		}

		// Determine group order: Navigation, active server, other servers, Actions
		const activeGuildName = activeGuild?.name;
		const orderedKeys = ['Navigation'];
		if (activeGuildName && byGroup.has(activeGuildName)) orderedKeys.push(activeGuildName);
		for (const key of byGroup.keys()) {
			if (!orderedKeys.includes(key) && key !== 'Actions') orderedKeys.push(key);
		}
		orderedKeys.push('Actions');

		/** @type {Command[]} */
		const result = [];
		for (const key of orderedKeys) {
			const items = byGroup.get(key);
			if (items) result.push(...items.map((i) => i.command));
		}
		return result;
	});

	// Reset selection when filter changes
	$effect(() => {
		void filteredCommands.length;
		selectedIndex = 0;
	});

	// Watch for external open requests
	$effect(() => {
		const v = commandPalette.version;
		if (v > 0) open();
	});

	/** Open the palette */
	async function open() {
		isOpen = true;
		query = '';
		selectedIndex = 0;
		document.body.style.overflow = 'hidden';
		await tick();
		inputEl?.focus();
	}

	/** Close the palette */
	function close() {
		isOpen = false;
		query = '';
		document.body.style.overflow = '';
	}

	/** Execute the currently selected command */
	function executeSelected() {
		const cmd = filteredCommands[selectedIndex];
		if (cmd) {
			close();
			cmd.action();
		}
	}

	/** Scroll the active item into view */
	function scrollActiveIntoView() {
		tick().then(() => {
			const active = listEl?.querySelector('[data-active="true"]');
			active?.scrollIntoView({ block: 'nearest' });
		});
	}

	/** Handle keyboard shortcuts for navigation */
	function handleKeydown(e) {
		if (!isOpen) {
			// Open with Cmd/Ctrl + K
			if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
				e.preventDefault();
				open();
			}
			return;
		}

		switch (e.key) {
			case 'Escape':
				e.preventDefault();
				close();
				break;
			case 'ArrowDown':
				e.preventDefault();
				selectedIndex = (selectedIndex + 1) % filteredCommands.length;
				scrollActiveIntoView();
				break;
			case 'ArrowUp':
				e.preventDefault();
				selectedIndex =
					(selectedIndex - 1 + filteredCommands.length) % filteredCommands.length;
				scrollActiveIntoView();
				break;
			case 'Enter':
				e.preventDefault();
				executeSelected();
				break;
		}
	}

	/** Close when clicking backdrop */
	function handleBackdropClick(e) {
		if (e.target === e.currentTarget) {
			close();
		}
	}

	/** Forward wheel events anywhere on the backdrop to the palette list */
	function handleWheel(e) {
		if (listEl) {
			e.preventDefault();
			listEl.scrollTop += e.deltaY;
		}
	}

	/** Detect OS for showing correct shortcut key */
	let _isMac = $state(false);
	onMount(() => {
		_isMac =
			navigator.platform?.toLowerCase().includes('mac') ??
			navigator.userAgent?.toLowerCase().includes('mac') ??
			false;
	});
</script>

<svelte:window onkeydown={handleKeydown} />

{#if isOpen}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="palette-backdrop" onclick={handleBackdropClick} onwheel={handleWheel}>
		<div class="palette" role="dialog" aria-label={tr('cmd.aria')}>
			<div class="palette-header">
				<svg
					class="search-icon"
					width="18"
					height="18"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
				>
					<circle cx="11" cy="11" r="8" />
					<line x1="21" y1="21" x2="16.65" y2="16.65" />
				</svg>
				<input
					bind:this={inputEl}
					bind:value={query}
					type="text"
					class="palette-input"
					placeholder={tr('cmd.placeholder')}
					spellcheck="false"
					autocomplete="off"
				/>
				<kbd class="palette-esc">{tr('cmd.esc')}</kbd>
			</div>

			<div class="palette-list" bind:this={listEl} role="listbox">
				{#if filteredCommands.length === 0}
					<div class="palette-empty">
						<span class="empty-icon">🔍</span>
						<span>{tr('cmd.noResults')} "<strong>{query}</strong>"</span>
					</div>
				{:else}
					{#each filteredCommands as cmd, idx}
						{#if idx === 0 || cmd.group !== filteredCommands[idx - 1].group}
							<div class="palette-group-label">{cmd.group}</div>
						{/if}
						<div
							class="palette-item"
							class:active={idx === selectedIndex}
							class:disabled={cmd.disabled}
							data-active={idx === selectedIndex}
							role="option"
							aria-selected={idx === selectedIndex}
							aria-disabled={cmd.disabled}
							tabindex="-1"
							onmouseenter={() => (selectedIndex = idx)}
							onclick={() => {
								close();
								cmd.action();
							}}
						>
							<!-- eslint-disable svelte/no-at-html-tags -- cmd.iconHtml is a component-defined, trusted icon string (not user input) -->
							<span class="item-icon"
								>{#if cmd.iconHtml}{@html cmd.iconHtml}{:else}{cmd.icon}{/if}</span
							>
							<!-- eslint-enable svelte/no-at-html-tags -->
							<div class="item-text">
								<span class="item-label-row">
									<span class="item-label">{cmd.label}</span>
									{#if cmd.badge}
										<span class="item-badge">{cmd.badge}</span>
									{/if}
								</span>
								{#if cmd.description}
									<span class="item-desc">{cmd.description}</span>
								{/if}
							</div>
							{#if idx === selectedIndex}
								<kbd class="item-hint">↵</kbd>
							{/if}
						</div>
					{/each}
				{/if}
			</div>

			<div class="palette-footer">
				<span class="footer-hint">
					<kbd>↑</kbd><kbd>↓</kbd>
					{tr('cmd.footer.navigate')}
				</span>
				<span class="footer-hint">
					<kbd>↵</kbd>
					{tr('cmd.footer.select')}
				</span>
				<span class="footer-hint">
					<kbd>esc</kbd>
					{tr('cmd.footer.close')}
				</span>
			</div>
		</div>
	</div>
{/if}

<style>
	.palette-backdrop {
		position: fixed;
		inset: 0;
		z-index: 9999;
		background: rgba(0, 0, 0, 0.5);
		display: flex;
		align-items: flex-start;
		justify-content: center;
		padding-top: min(20vh, 120px);
		backdrop-filter: blur(4px);
		-webkit-backdrop-filter: blur(4px);
		animation: fadeIn 0.12s ease-out;
	}

	@keyframes fadeIn {
		from {
			opacity: 0;
		}
		to {
			opacity: 1;
		}
	}

	@keyframes slideIn {
		from {
			opacity: 0;
			transform: scale(0.98) translateY(-8px);
		}
		to {
			opacity: 1;
			transform: scale(1) translateY(0);
		}
	}

	.palette {
		width: min(640px, calc(100vw - 2rem));
		max-height: min(480px, calc(100vh - 200px));
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow:
			var(--shadow-xl),
			0 0 0 1px var(--color-border-light);
		display: flex;
		flex-direction: column;
		overflow: hidden;
		animation: slideIn 0.15s ease-out;
	}

	.palette-header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 1rem 1rem;
		border-bottom: 1px solid var(--color-border);
	}

	.search-icon {
		flex-shrink: 0;
		color: var(--color-text-muted);
	}

	.palette-input {
		flex: 1;
		border: none;
		background: transparent;
		font-size: 1rem;
		color: var(--color-text);
		outline: none;
		font-family: inherit;
		min-width: 0;
	}

	.palette-input::placeholder {
		color: var(--color-text-light);
	}

	.palette-esc {
		flex-shrink: 0;
		padding: 0.125rem 0.5rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font-size: 0.7rem;
		color: var(--color-text-muted);
		font-family: inherit;
		line-height: 1.4;
	}

	.palette-list {
		flex: 1;
		overflow-y: auto;
		padding: 0.5rem;
	}

	.palette-group-label {
		padding: 0.5rem 0.5rem 0.25rem;
		font-size: 0.7rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-text-muted);
		user-select: none;
	}

	.palette-item {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.75rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
		transition: background var(--transition-fast);
		user-select: none;
	}

	.palette-item:hover,
	.palette-item.active {
		background: var(--color-primary-soft);
	}

	.palette-item.active {
		outline: 1px solid var(--color-primary);
		outline-offset: -1px;
	}

	.item-icon {
		font-size: 1.125rem;
		flex-shrink: 0;
		width: 1.5rem;
		text-align: center;
		line-height: 1;
	}

	.item-text {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.125rem;
	}

	.item-label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.item-label-row {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}

	.item-badge {
		flex-shrink: 0;
		padding: 0.125rem 0.5rem;
		border-radius: 999px;
		font-size: 0.62rem;
		font-weight: 700;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		line-height: 1.2;
		color: var(--color-primary);
		background: color-mix(in oklab, var(--color-primary) 18%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-primary) 50%, transparent);
	}

	.active .item-label {
		color: var(--color-primary);
	}

	.palette-item.disabled .item-label,
	.palette-item.disabled .item-desc {
		opacity: 0.75;
	}

	.item-desc {
		font-size: 0.75rem;
		color: var(--color-text-muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.item-hint {
		flex-shrink: 0;
		padding: 0.0625rem 0.5rem;
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font-size: 0.7rem;
		color: var(--color-text-muted);
		font-family: inherit;
	}

	.palette-empty {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5rem;
		padding: 2rem 1rem;
		color: var(--color-text-muted);
		font-size: 0.875rem;
	}

	.empty-icon {
		font-size: 1.5rem;
	}

	.palette-footer {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 0.5rem 1rem;
		border-top: 1px solid var(--color-border);
		background: var(--color-surface-elevated);
	}

	.footer-hint {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.7rem;
		color: var(--color-text-muted);
	}

	.footer-hint kbd {
		padding: 0.0625rem 0.5rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		font-size: 0.675rem;
		font-family: inherit;
		line-height: 1.4;
	}

	/* Mobile adjustments */
	@media (max-width: 640px) {
		.palette-backdrop {
			padding-top: 0;
			align-items: flex-start;
		}

		.palette {
			width: 100vw;
			max-height: 100vh;
			border-radius: 0;
			border: none;
		}

		.palette-footer {
			display: none;
		}
	}
</style>
