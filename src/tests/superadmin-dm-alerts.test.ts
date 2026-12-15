import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

// Keep the settings store in memory and Discord's REST client recording who got a DM.
const settings = new Map<string, string>();
const sent: Array<{ to: string; message: string }> = [];

vi.mock('$lib/db/global-settings.js', () => ({
	getGlobalSetting: async (_db: unknown, key: string, fallback: unknown = null) =>
		settings.has(key) ? settings.get(key) : fallback,
	setGlobalSetting: async (_db: unknown, key: string, value: string) => {
		settings.set(key, value);
		return { success: true };
	},
}));
vi.mock('$lib/discord/rest-client.js', () => ({
	createDiscordRestClient: () => ({
		users: {
			fetch: async (id: string) => ({
				send: async (message: string) => {
					sent.push({ to: id, message });
				},
			}),
		},
	}),
}));
vi.mock('$lib/log.js', () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import {
	ALERT_CATEGORY_KEYS,
	getAlertSettings,
	notifyDirectoryListed,
	notifyIdeaSubmitted,
	notifyServerJoined,
	notifySuperAdmins,
	setAlertPreference,
} from '../lib/server/superadmin-notifications.js';

const platform = (admins: string[]) => ({
	env: { DB: {}, DISCORD_BOT_TOKEN: 'tok', ADMIN_USER_IDS: admins.join(',') },
});

afterEach(() => {
	settings.clear();
	sent.length = 0;
});

describe('superadmin DM alerts', () => {
	it('sends nothing until a superadmin opts in', async () => {
		const result = await notifyServerJoined(platform(['a']), { id: '1', name: 'S' });
		expect(result.skipped).toBe(true);
		expect(sent).toEqual([]);
	});

	it('DMs only the superadmins who switched that alert on', async () => {
		await setAlertPreference({}, 'a', 'server_joined', true);
		await setAlertPreference({}, 'b', 'server_joined', false);

		await notifyServerJoined(platform(['a', 'b', 'c']), {
			id: '1',
			name: 'Space',
			memberCount: 9,
		});

		expect(sent.map((s) => s.to)).toEqual(['a']);
		expect(sent[0].message).toContain('Space');
		expect(sent[0].message).toContain('Members: 9');
	});

	it('keeps one alert separate from another', async () => {
		await setAlertPreference({}, 'a', 'directory_listed', true);
		await notifyServerJoined(platform(['a']), { id: '1', name: 'S' });
		expect(sent).toEqual([]);
		await notifyDirectoryListed(platform(['a']), { id: '1', name: 'S' }, { headline: 'Hi' });
		expect(sent).toHaveLength(1);
	});

	it('lets a superadmin turn an alert back off', async () => {
		await setAlertPreference({}, 'a', 'server_left', true);
		await setAlertPreference({}, 'a', 'server_left', false);
		expect((await getAlertSettings({}, 'a')).server_left).toBe(false);
	});

	it('still honours the old install-wide first-login switch until someone chooses', async () => {
		settings.set('superadmin_first_login_dm_enabled', 'true');
		expect((await getAlertSettings({}, 'a')).user_signin).toBe(true);
		await setAlertPreference({}, 'a', 'user_signin', false);
		expect((await getAlertSettings({}, 'a')).user_signin).toBe(false);
	});

	it('rejects an unknown category', async () => {
		expect((await setAlertPreference({}, 'a', 'bogus', true)).success).toBe(false);
		expect((await notifySuperAdmins(platform(['a']), 'bogus', 'x')).skipped).toBe(true);
	});

	it('ignores garbage in a stored preference', async () => {
		settings.set('superadmin_dm_alerts:a', '{not json');
		expect(Object.values(await getAlertSettings({}, 'a')).every((v) => v === false)).toBe(true);
	});

	it('property: exactly the opted-in superadmins are messaged, for any mix of choices', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...ALERT_CATEGORY_KEYS),
				fc.array(fc.option(fc.boolean(), { nil: undefined }), {
					minLength: 1,
					maxLength: 6,
				}),
				async (category, choices) => {
					settings.clear();
					sent.length = 0;
					const admins = choices.map((_, i) => `admin${i}`);
					for (const [i, choice] of choices.entries()) {
						if (choice !== undefined)
							await setAlertPreference({}, admins[i], category, choice);
					}

					await notifySuperAdmins(platform(admins), category, 'hello');

					const expected = admins.filter((_, i) => choices[i] === true);
					expect(sent.map((s) => s.to).sort()).toEqual(expected.sort());
				}
			)
		);
	});

	it('DMs an idea alert only to those who chose it, with a safe excerpt', async () => {
		await setAlertPreference({}, 'a', 'idea_submitted', true);
		await notifyIdeaSubmitted(platform(['a', 'b']), {
			title: '',
			body: 'Add a ```dark``` mode\n\nplease '.padEnd(900, 'x'),
			userName: 'Sam',
			userId: '42',
			source: 'command',
			guildId: '7',
		});
		expect(sent.map((m) => m.to)).toEqual(['a']);
		const text = sent[0].message;
		expect(text).toContain('New SpaceBot idea.');
		expect(text).toContain('Sam (42) via /idea');
		expect(text).toContain('Server ID: 7');
		// Sender text cannot close the code block early or run long.
		expect(text.match(/```/g)).toHaveLength(2);
		expect(text.length).toBeLessThan(900);
	});

	it('lists the idea alert for the settings page and does not default it on', async () => {
		expect(ALERT_CATEGORY_KEYS).toContain('idea_submitted');
		expect((await getAlertSettings({}, 'a')).idea_submitted).toBe(false);
	});
});
