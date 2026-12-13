/**
 * Who the agent may record in this session: members whose signature counts, and only when the
 * release covers recording. Anyone else is not in the list, so the agent drops their audio.
 */
import { json } from '@sveltejs/kit';
import { authAgent, sessionFor } from '$lib/server/recorder-api.js';
import { roster } from '$lib/server/release-service.js';
import { discordFor } from '$lib/server/shiritori-api.js';

export async function GET({ request, params, platform, url }) {
	const db = (platform as any)?.env?.DB;
	if (!db) return json({ error: 'Not available' }, { status: 503 });
	const agent = await authAgent(request, db);
	if (!agent) return json({ error: 'Unauthorized' }, { status: 401 });
	const found = await sessionFor(db, agent, Number(params.sid));
	if (!found) return json({ error: 'No such session' }, { status: 404 });
	const rest = discordFor(platform);
	const ids = await roster({ db, rest, origin: url.origin }, found.release);
	const users = [];
	for (const id of ids) {
		let name = id;
		let avatar: string | null = null;
		try {
			const m: any = await rest?.members.fetch(found.release.guildId, id);
			name = m?.nick || m?.user?.global_name || m?.user?.username || id;
			const hash = m?.avatar
				? { h: m.avatar, g: true }
				: m?.user?.avatar
					? { h: m.user.avatar, g: false }
					: null;
			if (hash)
				avatar = hash.g
					? `https://cdn.discordapp.com/guilds/${found.release.guildId}/users/${id}/avatars/${hash.h}.png?size=256`
					: `https://cdn.discordapp.com/avatars/${id}/${hash.h}.png?size=256`;
		} catch {
			// A name we cannot read is the id; the recording still works.
		}
		// No picture set: Discord's own default one, so the video never has an empty circle.
		if (!avatar) {
			let n = 0;
			try {
				n = Number((BigInt(id) >> 22n) % 6n);
			} catch {
				// not a number: first picture
			}
			avatar = `https://cdn.discordapp.com/embed/avatars/${n}.png`;
		}
		users.push({ user_id: id, name, avatar_url: avatar });
	}
	return json({ session_id: found.session.id, users });
}
