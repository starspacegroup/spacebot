import { fail } from '@sveltejs/kit';
import { getBuiltInCommandsForGuild } from '$lib/db/commands.js';
import { getGuildChannels } from '$lib/db/guild-channels.js';
import { listTokens, setTokenEnabled, tokenStats } from '$lib/db/tokens.js';
import { requireFullAdmin, tokenAdminGuard } from '$lib/server/token-admin.js';
import { TOKEN_COMMANDS } from '$lib/server/token-commands.js';
import { describeRule } from '$lib/tokens/describe.js';
import { LIMITS } from '$lib/tokens/engine.js';

export async function load(event: any) {
	const { db, guild } = await tokenAdminGuard(event);
	const serverId = event.params.serverId;
	const [tokens, stats, channels, builtIn] = await Promise.all([
		listTokens(db, serverId),
		tokenStats(db, serverId),
		getGuildChannels(db, serverId).catch(() => []),
		getBuiltInCommandsForGuild(db, serverId).catch(() => []),
	]);
	const channelName = (id: string) => {
		const c = channels.find((x) => x.channelId === id);
		return c ? `#${c.name}` : '#deleted-channel';
	};
	return {
		serverId,
		guild,
		limits: { tokens: LIMITS.tokensPerServer },
		tokens: tokens.map((t) => ({
			id: t.id,
			name: t.name,
			plural: t.plural,
			emoji: t.emoji,
			description: t.description,
			enabled: t.enabled,
			holders: stats.get(t.id)?.holders ?? 0,
			total: stats.get(t.id)?.total ?? 0,
			rules: t.rules.map((r) => describeRule(r, t, channelName)),
			announces: t.announceMode !== 'off',
		})),
		commands: TOKEN_COMMANDS.map((name) => ({
			name,
			enabled: !!builtIn.find((c: any) => c.name === name)?.enabled,
		})),
	};
}

export const actions = {
	toggle: async (event: any) => {
		const { request, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = platform?.env?.DB;
		const fd = await request.formData();
		const id = Number(fd.get('id'));
		if (!db || !Number.isInteger(id))
			return fail(400, { success: false, message: 'Bad request' });
		const ok = await setTokenEnabled(db, params.serverId, id, fd.get('enabled') === 'true');
		return ok
			? {
					success: true,
					message:
						fd.get('enabled') === 'true' ? 'Token turned on.' : 'Token turned off.',
				}
			: fail(404, { success: false, message: 'Token not found.' });
	},
};
