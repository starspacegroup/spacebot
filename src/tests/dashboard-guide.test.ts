import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
	atLimit,
	buildAttention,
	buildChecklist,
	buildDestinationGroups,
	checklistDone,
	filterGroups,
	installHref,
	type AttentionInput,
} from '$lib/dashboard-guide.js';

const SID = '123456789012345678';

const usage = fc
	.record({
		active: fc.nat(20),
		inactive: fc.nat(20),
	})
	.map((u) => ({ ...u, total: u.active + u.inactive }));

const inputArb: fc.Arbitrary<AttentionInput> = fc.record({
	serverId: fc.constant(SID),
	botInGuild: fc.boolean(),
	sessionExpired: fc.boolean(),
	isFullAdmin: fc.boolean(),
	commandSync: fc.option(
		fc.record({
			syncedAt: fc.option(fc.constant('2026-12-01 00:00:00'), { nil: null }),
			lastError: fc.option(fc.constant('boom'), { nil: null }),
		}),
		{ nil: null }
	),
	featureCounts: fc.option(
		fc.record({ automations: usage, commands: usage, integrations: usage }),
		{ nil: null }
	),
	planLimits: fc.option(
		fc.record({
			max_automations: fc.option(fc.nat(20), { nil: null }),
			max_commands: fc.option(fc.nat(20), { nil: null }),
		}),
		{ nil: null }
	),
	loggingChannelId: fc.constantFrom(undefined, null, '555'),
	voiceCleanupChannels: fc.option(fc.nat(5), { nil: null }),
});

const healthy: AttentionInput = {
	serverId: SID,
	botInGuild: true,
	sessionExpired: false,
	isFullAdmin: true,
	commandSync: { syncedAt: '2026-12-01 00:00:00', lastError: null },
	featureCounts: {
		automations: { active: 2, inactive: 0, total: 2 },
		commands: { active: 3, inactive: 0, total: 3 },
		integrations: { active: 0, inactive: 0, total: 0 },
	},
	planLimits: { max_automations: 9, max_commands: 9 },
	loggingChannelId: '555',
	voiceCleanupChannels: 1,
};

const ids = (input: AttentionInput) => buildAttention(input).map((i) => i.id);

describe('atLimit', () => {
	it('treats a missing limit as unlimited', () => {
		expect(atLimit(99, null)).toBe(false);
		expect(atLimit(99, undefined)).toBe(false);
	});
	it('is true from the cap up', () => {
		expect(atLimit(3, 3)).toBe(true);
		expect(atLimit(2, 3)).toBe(false);
	});
});

describe('buildAttention', () => {
	it('is quiet for a healthy, configured server', () => {
		expect(ids(healthy)).toEqual([]);
	});

	it('says only that the bot is missing when it is not in the server', () => {
		expect(buildAttention({ ...healthy, botInGuild: false })).toEqual([
			{ id: 'bot-missing', severity: 'critical', href: installHref },
		]);
	});

	it('reports a failed command sync as critical, and a never-synced server as info', () => {
		const failed = buildAttention({
			...healthy,
			commandSync: { syncedAt: null, lastError: 'Missing Access' },
		});
		expect(failed[0]).toMatchObject({ id: 'sync-error', severity: 'critical' });
		const never = buildAttention({ ...healthy, commandSync: null });
		expect(never).toEqual([
			{ id: 'sync-pending', severity: 'info', href: `/admin/${SID}/commands` },
		]);
	});

	it('does not guess while the stats are loading', () => {
		const out = ids({
			...healthy,
			featureCounts: null,
			planLimits: null,
			loggingChannelId: undefined,
		});
		expect(out).toEqual([]);
	});

	it('flags features that are on but empty, off, or capped', () => {
		const out = ids({
			...healthy,
			featureCounts: {
				automations: { active: 0, inactive: 2, total: 2 },
				commands: { active: 9, inactive: 0, total: 9 },
			},
		});
		expect(out).toContain('automations-all-off');
		expect(out).toContain('commands-at-limit');
	});

	it('points a server at a safety ceiling to support, never to an upgrade', () => {
		const capped = {
			...healthy,
			featureCounts: { commands: { active: 9, inactive: 0, total: 9 } },
		};
		const full = buildAttention(capped).find((i) => i.id === 'commands-at-limit');
		const lesser = buildAttention({ ...capped, isFullAdmin: false }).find(
			(i) => i.id === 'commands-at-limit'
		);
		expect(full?.href).toBe('/support');
		expect(lesser?.href).toBe('/support');
	});

	it('suggests the logging channel and voice cleanup, to full administrators only', () => {
		const input = { ...healthy, loggingChannelId: null, voiceCleanupChannels: 0 };
		expect(ids(input)).toEqual(expect.arrayContaining(['no-log-channel', 'voice-cleanup-off']));
		const lesser = ids({ ...input, isFullAdmin: false });
		expect(lesser).not.toContain('no-log-channel');
		expect(lesser).not.toContain('voice-cleanup-off');
	});

	it('property: sorted by severity, ids unique, hrefs stay on this server, the OAuth start or support', () => {
		const rank = { critical: 0, warning: 1, info: 2 };
		fc.assert(
			fc.property(inputArb, (input) => {
				const items = buildAttention(input);
				for (let i = 1; i < items.length; i++) {
					expect(rank[items[i - 1].severity]).toBeLessThanOrEqual(
						rank[items[i].severity]
					);
				}
				expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
				for (const item of items) {
					if (item.href)
						expect(
							item.href.startsWith(`/admin/${SID}`) ||
								item.href.startsWith('/api/auth/discord?') ||
								item.href === '/support'
						).toBe(true);
				}
			})
		);
	});

	it('property: nothing but session/bot items when the bot is missing', () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const out = ids({ ...input, botInGuild: false });
				expect(out.every((id) => id === 'session' || id === 'bot-missing')).toBe(true);
				expect(out).toContain('bot-missing');
			})
		);
	});

	it('property: an expired session always shows, first', () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const out = buildAttention({ ...input, sessionExpired: true });
				expect(out[0]?.id).toBe('session');
			})
		);
	});

	it('property: admin-only suggestions never reach someone without the permission', () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const out = ids({ ...input, isFullAdmin: false });
				expect(out).not.toContain('no-log-channel');
				expect(out).not.toContain('voice-cleanup-off');
			})
		);
	});
});

describe('buildChecklist', () => {
	it('is empty until stats load, and when the bot is absent', () => {
		expect(buildChecklist({ ...healthy, featureCounts: null })).toEqual([]);
		expect(buildChecklist({ ...healthy, botInGuild: false })).toEqual([]);
	});
	it('marks steps from real counts', () => {
		const steps = buildChecklist({
			...healthy,
			featureCounts: {
				commands: { active: 0, inactive: 0, total: 0 },
				automations: { active: 1, inactive: 0, total: 1 },
			},
			loggingChannelId: null,
		});
		expect(steps.map((s) => [s.id, s.done])).toEqual([
			['commands', false],
			['automations', true],
			['logging', false],
		]);
		expect(checklistDone(steps)).toBe(1);
	});
	it('property: done never exceeds the step count; logging step only for full admins', () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const steps = buildChecklist(input);
				expect(checklistDone(steps)).toBeLessThanOrEqual(steps.length);
				if (!input.isFullAdmin) expect(steps.some((s) => s.id === 'logging')).toBe(false);
			})
		);
	});
});

describe('buildDestinationGroups', () => {
	const all = (g: ReturnType<typeof buildDestinationGroups>) => g.flatMap((x) => x.items);
	const make = (over = {}) =>
		buildDestinationGroups({
			serverId: SID,
			isFullAdmin: true,
			isSuperAdmin: false,
			observances: false,
			...over,
		});

	it('hides Observances unless the server is allowed it', () => {
		expect(all(make()).some((d) => d.id === 'observances')).toBe(false);
		expect(all(make({ observances: true })).some((d) => d.id === 'observances')).toBe(true);
	});

	it('includes voice chat cleanup for a full administrator', () => {
		const found = all(make());
		expect(found.find((d) => d.id === 'voiceChat')?.href).toBe(`/admin/${SID}/voice-chat`);
	});

	it('shows Releases and Contracts to a Manage Server member only for the role they hold', () => {
		const ids = (over = {}) => all(make({ isFullAdmin: false, ...over })).map((d) => d.id);
		expect(ids()).not.toContain('releases');
		expect(ids()).not.toContain('contracts');
		expect(ids({ roleFeatures: { releases: true } })).toContain('releases');
		expect(ids({ roleFeatures: { releases: true } })).not.toContain('contracts');
		expect(ids({ roleFeatures: { contracts: true } })).toContain('contracts');
		expect(ids({ roleFeatures: { contracts: true } })).not.toContain('releases');
		// A role never opens the other full-admin pages.
		expect(ids({ roleFeatures: { releases: true, contracts: true } })).not.toContain(
			'settings'
		);
		expect(all(make()).map((d) => d.id)).toEqual(
			expect.arrayContaining(['releases', 'contracts'])
		);
	});

	it('locks the AI assistant for anyone but a superadmin', () => {
		expect(all(make()).find((d) => d.id === 'ai')?.locked).toBe(true);
		expect(all(make({ isSuperAdmin: true })).find((d) => d.id === 'ai')?.locked).toBe(false);
	});

	it('property: ids unique; every href is under this server; full-admin pages are withheld', () => {
		const adminOnly = [
			'settings',
			'account',
			'voiceChat',
			'apiKeys',
			'webhooks',
			'botIdentity',
			'listing',
		];
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(isFullAdmin, isSuperAdmin, observances) => {
					const found = all(make({ isFullAdmin, isSuperAdmin, observances }));
					expect(new Set(found.map((d) => d.id)).size).toBe(found.length);
					for (const d of found) expect(d.href.startsWith(`/admin/${SID}/`)).toBe(true);
					if (!isFullAdmin)
						for (const id of adminOnly)
							expect(found.some((d) => d.id === id)).toBe(false);
				}
			)
		);
	});
});

describe('filterGroups', () => {
	const groups = buildDestinationGroups({
		serverId: SID,
		isFullAdmin: true,
		isSuperAdmin: true,
		observances: true,
	});
	const text = (id: string) => id;

	it('keeps everything for an empty query', () => {
		expect(filterGroups(groups, '   ', text)).toBe(groups);
	});

	it('matches keywords as well as text, and drops empty groups', () => {
		const out = filterGroups(groups, 'cleanup', text);
		expect(out.flatMap((g) => g.items.map((i) => i.id))).toEqual(['voiceChat']);
		expect(out).toHaveLength(1);
	});

	it('property: a result is a subset, and every word is found in each kept item', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 12 }), (query) => {
				const out = filterGroups(groups, query, text);
				const before = new Set(groups.flatMap((g) => g.items.map((i) => i.id)));
				const words = query.toLowerCase().split(/\s+/).filter(Boolean);
				for (const item of out.flatMap((g) => g.items)) {
					expect(before.has(item.id)).toBe(true);
					const hay = `${item.id} ${item.keywords ?? ''}`.toLowerCase();
					for (const w of words) expect(hay.includes(w)).toBe(true);
				}
				for (const g of out) expect(g.items.length).toBeGreaterThan(0);
			})
		);
	});
});
