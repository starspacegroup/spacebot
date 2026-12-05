import { describe, expect, it, vi } from 'vitest';

const saved: string[][] = [];
vi.mock('$lib/db/guild-channels.js', () => ({
	CHANNEL_TYPES: { VOICE: 2, STAGE: 13, TEXT: 0 },
	getGuildChannels: async () => [
		{ channelId: '100000000000000001', type: 2, name: 'Lounge' },
		{ channelId: '100000000000000002', type: 13, name: 'Stage' },
		{ channelId: '100000000000000003', type: 0, name: 'general' },
	],
}));
vi.mock('$lib/db/voice-chat-cleanup.js', () => ({
	listCleanupChannels: async () => [],
	replaceCleanupChannels: async (_db: any, _g: string, ids: string[]) => void saved.push(ids),
}));
vi.mock('$lib/server/voice-chat-notice.js', () => ({ removeNotices: async () => {} }));
vi.mock('$lib/discord/guilds.js', () => ({ hasFullAdminPermission: () => true }));
vi.mock('$lib/server/superadmin-guard.js', () => ({ checkIsSuperAdmin: () => false }));

import { actions } from '../routes/admin/[serverId]/voice-chat/+page.server.js';

describe('voice chat save action', () => {
	it("keeps only this server's voice and stage channels", async () => {
		const fd = new FormData();
		for (const id of [
			'100000000000000001', // voice, this server
			'100000000000000002', // stage, this server
			'100000000000000003', // a text channel of this server
			'555555555555555555', // some other server's channel
		]) {
			fd.append('channel', id);
		}
		await actions.save({
			request: { formData: async () => fd },
			cookies: { get: () => '293484886726279168' },
			platform: { env: { DB: {} } },
			params: { serverId: '1009583217948491928' },
		});
		expect(saved.at(-1)).toEqual(['100000000000000001', '100000000000000002']);
	});
});
