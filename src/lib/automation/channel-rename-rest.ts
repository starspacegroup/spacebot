/** The Discord side of channel-rename.ts, over REST: used by the app endpoint and the minute job. */

import type { RenameIO } from './channel-rename.js';

const API = 'https://discord.com/api/v10';

/**
 * Read and set a channel's name with the bot's token. A channel that belongs to another server
 * reads as missing, so an automation can only rename channels of its own server.
 */
export function restRenameIO(botToken: string, guildId: string): RenameIO {
	const headers = { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' };
	return {
		async getName(channelId) {
			if (!/^\d{17,20}$/.test(channelId)) return null;
			const res = await fetch(`${API}/channels/${channelId}`, { headers });
			// Only a channel that is truly gone reads as missing; a 429 or 5xx is "try again later".
			if (res.status === 404) return null;
			if (!res.ok) throw new Error(`channel read failed (${res.status})`);
			const ch = (await res.json()) as any;
			if (String(ch?.guild_id) !== String(guildId) || typeof ch?.name !== 'string')
				return null;
			return ch.name;
		},
		async setName(channelId, name) {
			const res = await fetch(`${API}/channels/${channelId}`, {
				method: 'PATCH',
				headers: { ...headers, 'X-Audit-Log-Reason': 'Renamed by an automation' },
				body: JSON.stringify({ name }),
			});
			if (res.ok) return { ok: true };
			if (res.status === 429) return { ok: false, limited: true };
			if (res.status === 403) {
				return {
					ok: false,
					error: 'SpaceBot needs Manage Channels in that channel to rename it.',
				};
			}
			return { ok: false, error: `Could not rename the channel (${res.status})` };
		},
	};
}
