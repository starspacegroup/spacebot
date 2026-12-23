/**
 * The server home dashboard's guidance, as pure functions so the rules can be tested:
 *
 *  - buildAttention: what needs the admin's eye, from state the page already has.
 *  - buildChecklist: the get-started steps and which are done.
 *  - buildDestinationGroups / filterGroups: the grouped links and the search over them.
 *
 * Nothing here reads the network or the database. Anything not known yet (the stats are still
 * loading) is `null`, and a rule that needs it stays quiet rather than guess.
 */

export type Severity = 'critical' | 'warning' | 'info';

export interface Usage {
	active: number;
	inactive: number;
	total: number;
}

export interface FeatureCounts {
	automations?: Usage | null;
	commands?: (Usage & { builtInActive?: number; builtInTotal?: number }) | null;
	integrations?: Usage | null;
}

export interface AttentionInput {
	serverId: string;
	botInGuild: boolean;
	/** The Discord session died while the page was open. */
	sessionExpired: boolean;
	/** Can this person open Settings and the other full-administrator pages? */
	isFullAdmin: boolean;
	/** null: the server has never been synced (or the record could not be read). */
	commandSync: { syncedAt: string | null; lastError: string | null } | null;
	/** null until the stats have loaded. */
	featureCounts: FeatureCounts | null;
	planLimits: { max_automations?: number | null; max_commands?: number | null } | null;
	/** undefined until the stats have loaded; null once loaded and not set. */
	loggingChannelId: string | null | undefined;
	/** null when it could not be read. */
	voiceCleanupChannels: number | null;
}

export interface AttentionItem {
	/** i18n keys are adash.attn.<id>.title / .body / .cta */
	id: string;
	severity: Severity;
	/** Where the fix is. null: nothing the viewer can open (or nothing to do). */
	href: string | null;
}

const RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

export const installHref = '/api/auth/discord?flow=install';
export const reauthHref = (serverId: string) =>
	`/api/auth/discord?return_to=${encodeURIComponent(`/admin/${serverId}`)}`;

/** At the server's safety ceiling? A missing or null limit means unlimited. */
export function atLimit(active: number, limit: number | null | undefined): boolean {
	return typeof limit === 'number' && limit >= 0 && active >= limit;
}

export function buildAttention(input: AttentionInput): AttentionItem[] {
	const base = `/admin/${input.serverId}`;
	const items: AttentionItem[] = [];

	if (input.sessionExpired) {
		items.push({ id: 'session', severity: 'critical', href: reauthHref(input.serverId) });
	}

	if (!input.botInGuild) {
		// Everything else is about a bot that is not here.
		items.push({ id: 'bot-missing', severity: 'critical', href: installHref });
		return sortItems(items);
	}

	const sync = input.commandSync;
	if (sync?.lastError) {
		items.push({ id: 'sync-error', severity: 'critical', href: `${base}/commands` });
	} else if (!sync?.syncedAt) {
		items.push({ id: 'sync-pending', severity: 'info', href: `${base}/commands` });
	}

	const fc = input.featureCounts;
	if (fc) {
		// No upgrade exists: a server at a safety ceiling asks SpaceBot support to raise it.
		const limitHelp = '/support';
		const cmd = fc.commands;
		const auto = fc.automations;
		const limits = input.planLimits;

		if (cmd && cmd.total > 0 && cmd.active === 0) {
			items.push({ id: 'commands-all-off', severity: 'warning', href: `${base}/commands` });
		} else if (cmd && cmd.total === 0) {
			items.push({ id: 'no-commands', severity: 'info', href: `${base}/commands` });
		}
		if (cmd && atLimit(cmd.active, limits?.max_commands)) {
			items.push({ id: 'commands-at-limit', severity: 'warning', href: limitHelp });
		}

		if (auto && auto.total > 0 && auto.active === 0) {
			items.push({
				id: 'automations-all-off',
				severity: 'warning',
				href: `${base}/automations`,
			});
		} else if (auto && auto.total === 0) {
			items.push({ id: 'no-automations', severity: 'info', href: `${base}/automations` });
		}
		if (auto && atLimit(auto.active, limits?.max_automations)) {
			items.push({ id: 'automations-at-limit', severity: 'warning', href: limitHelp });
		}
	}

	if (input.isFullAdmin) {
		if (input.loggingChannelId === null) {
			items.push({ id: 'no-log-channel', severity: 'info', href: `${base}/settings` });
		}
		if (input.voiceCleanupChannels === 0) {
			items.push({ id: 'voice-cleanup-off', severity: 'info', href: `${base}/voice-chat` });
		}
	}

	return sortItems(items);
}

function sortItems(items: AttentionItem[]): AttentionItem[] {
	// Array.prototype.sort is stable: equal severities keep the order they were found in.
	return [...items].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

export interface ChecklistStep {
	id: string;
	done: boolean;
	href: string;
}

/**
 * The get-started steps. Empty until the stats have loaded (we do not know what is done yet) and
 * when the bot is not in the server (the first step is then the attention item).
 */
export function buildChecklist(input: AttentionInput): ChecklistStep[] {
	const fc = input.featureCounts;
	if (!fc || !input.botInGuild) return [];
	const base = `/admin/${input.serverId}`;
	const steps: ChecklistStep[] = [
		{ id: 'commands', done: (fc.commands?.active ?? 0) > 0, href: `${base}/commands` },
		{ id: 'automations', done: (fc.automations?.active ?? 0) > 0, href: `${base}/automations` },
	];
	if (input.isFullAdmin) {
		steps.push({
			id: 'logging',
			done: input.loggingChannelId !== null && input.loggingChannelId !== undefined,
			href: `${base}/settings`,
		});
	}
	return steps;
}

export const checklistDone = (steps: ChecklistStep[]) => steps.filter((s) => s.done).length;

// ---------------------------------------------------------------------------------------------
// Destinations

const SVG_ATTRS =
	'width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

/** A slash inside a rounded square, like Discord's slash-command picker. */
const SLASH_ICON = `<svg ${SVG_ATTRS}><rect x="3" y="3" width="18" height="18" rx="4"/><line x1="14.5" y1="7" x2="9.5" y2="17"/></svg>`;

export type GroupId = 'automate' | 'community' | 'safety' | 'server';

export interface Destination {
	/** i18n keys are adash.links.<id> and adash.links.<id>Desc */
	id: string;
	icon: string;
	/** Trusted, component-defined inline SVG drawn instead of the emoji (never user input). */
	iconHtml?: string;
	href: string;
	/** Extra words the search matches besides the title and description. */
	keywords?: string;
	/** Which usage counter to show on the card, if any. */
	usage?: 'automations' | 'commands' | 'integrations';
	comingSoon?: boolean;
	/** Visible but not clickable for this viewer. */
	locked?: boolean;
}

export interface DestinationGroup {
	id: GroupId;
	items: Destination[];
}

export interface DestinationInput {
	serverId: string;
	isFullAdmin: boolean;
	isSuperAdmin: boolean;
	/** Result of observancesAvailable(serverId). */
	observances: boolean;
	/**
	 * Sections a Manage Server member opens through a role saved on Settings. A full
	 * administrator sees these anyway.
	 */
	roleFeatures?: { releases?: boolean; contracts?: boolean };
}

export function buildDestinationGroups(input: DestinationInput): DestinationGroup[] {
	const base = `/admin/${input.serverId}`;
	const full = input.isFullAdmin;

	const automate: Destination[] = [
		{
			id: 'commands',
			icon: '/',
			iconHtml: SLASH_ICON,
			href: `${base}/commands`,
			usage: 'commands',
			keywords: 'slash apps menu right-click delete message moderator',
		},
		{ id: 'automations', icon: '⚡', href: `${base}/automations`, usage: 'automations' },
		{
			id: 'integrations',
			icon: '🔌',
			href: `${base}/integrations`,
			usage: 'integrations',
			keywords: 'github connect apps',
		},
	];
	if (full) {
		automate.push({
			id: 'webhooks',
			icon: '📨',
			href: `${base}/webhooks`,
			keywords: 'incoming post',
		});
	}
	automate.push(
		{
			id: 'ai',
			icon: '🤖',
			href: `${base}/chat`,
			comingSoon: true,
			locked: !input.isSuperAdmin,
			keywords: 'assistant chat',
		},
		{ id: 'importExport', icon: '📦', href: `${base}/import-export`, keywords: 'backup share' }
	);

	const community: Destination[] = [
		{ id: 'rooms', icon: '🚪', href: `${base}/rooms`, keywords: 'channels temporary' },
		{ id: 'activity', icon: '🚀', href: `${base}/activity`, keywords: 'games timebox voice' },
		{ id: 'topics', icon: '🗨️', href: `${base}/topics`, keywords: 'conversation' },
		{ id: 'personality', icon: '🧩', href: `${base}/personality`, keywords: 'quiz test' },
		{ id: 'events', icon: '📅', href: `${base}/scheduled-server-events`, keywords: 'schedule' },
	];
	if (input.observances) {
		community.push({
			id: 'observances',
			icon: '🕯️',
			href: `${base}/observances`,
			keywords: 'anniversary history',
		});
	}
	if (full) {
		community.push({
			id: 'tokens',
			icon: '🪙',
			href: `${base}/tokens`,
			keywords: 'points currency coins stars rewards leaderboard score',
		});
		community.push({
			id: 'listing',
			icon: '🪐',
			href: `${base}/listing`,
			keywords: 'directory browser discover',
		});
	}

	if (full || input.roleFeatures?.releases) {
		community.push({
			id: 'releases',
			icon: '🎙️',
			href: `${base}/releases`,
			keywords:
				'podcast release consent signature waiver recording green room screening guest',
		});
	}
	if (full || input.roleFeatures?.contracts) {
		community.push({
			id: 'contracts',
			icon: '✍️',
			href: `${base}/contracts`,
			keywords: 'contract agreement sign signature nda esign document sponsor',
		});
	}

	const safety: Destination[] = [
		{ id: 'logs', icon: '🧾', href: `${base}/logs`, keywords: 'audit moderation events' },
	];
	if (full) {
		safety.push(
			{
				id: 'voiceChat',
				icon: '🎙️',
				href: `${base}/voice-chat`,
				keywords: 'voice chat cleanup messages leave',
			},
			{ id: 'apiKeys', icon: '🔑', href: `${base}/api-keys`, keywords: 'token access' }
		);
	}

	const server: Destination[] = [
		{ id: 'stats', icon: '📈', href: `${base}/stats`, keywords: 'growth analytics' },
	];
	if (full) {
		server.push(
			{
				id: 'settings',
				icon: '🛠️',
				href: `${base}/settings`,
				keywords: 'permissions logging',
			},
			{
				id: 'botIdentity',
				icon: '🪪',
				href: `${base}/bot-identity`,
				keywords: 'name avatar image',
			},
			{
				id: 'account',
				icon: '⚙️',
				href: `${base}/billing`,
				keywords: 'usage billing limits',
			}
		);
	}

	return [
		{ id: 'automate', items: automate },
		{ id: 'community', items: community },
		{ id: 'safety', items: safety },
		{ id: 'server', items: server },
	];
}

/**
 * Keep the destinations whose text matches every word of the query. `text` gives the visible
 * title and description for an id (so the match follows the language on screen). Groups left
 * empty are dropped. An empty query keeps everything.
 */
export function filterGroups(
	groups: DestinationGroup[],
	query: string,
	text: (id: string) => string
): DestinationGroup[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return groups;
	return groups
		.map((g) => ({
			...g,
			items: g.items.filter((item) => {
				const hay = `${text(item.id)} ${item.keywords ?? ''}`.toLowerCase();
				return words.every((w) => hay.includes(w));
			}),
		}))
		.filter((g) => g.items.length > 0);
}
