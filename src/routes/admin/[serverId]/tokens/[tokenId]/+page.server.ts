import { fail, redirect } from '@sveltejs/kit';
import {
	adjustBalance,
	deleteToken,
	getToken,
	leaderboard,
	recentLedger,
	resetToken,
	saveRules,
	tokenStats,
	updateToken,
} from '$lib/db/tokens.js';
import {
	memberNames,
	parseTokenForm,
	requireFullAdmin,
	tokenAdminGuard,
} from '$lib/server/token-admin.js';
import { sendAnnouncements } from '$lib/server/token-announce.js';
import { LIMITS } from '$lib/tokens/engine.js';

export async function load(event: any) {
	const { db, guild } = await tokenAdminGuard(event);
	const serverId = event.params.serverId;
	const id = Number(event.params.tokenId);
	const token = Number.isInteger(id) ? await getToken(db, serverId, id) : null;
	if (!token) throw redirect(302, `/admin/${serverId}/tokens`);
	const [board, ledger, stats] = await Promise.all([
		leaderboard(db, serverId, id, 25),
		recentLedger(db, serverId, id, 30),
		tokenStats(db, serverId),
	]);
	const names = await memberNames(db, serverId, [
		...board.map((r) => r.userId),
		...ledger.flatMap((l) => [l.userId, l.actorId ?? '']).filter(Boolean),
	]);
	const who = (uid: string | null) => (uid ? (names.get(uid) ?? uid) : null);
	return {
		serverId,
		guild,
		token,
		limits: LIMITS,
		stats: stats.get(id) ?? { holders: 0, total: 0 },
		board: board.map((r) => ({ ...r, name: who(r.userId) })),
		ledger: ledger.map((l) => ({ ...l, name: who(l.userId), actorName: who(l.actorId) })),
	};
}

const gone = () => fail(404, { success: false, message: 'Token not found.' });

export const actions = {
	save: async (event: any) => {
		const { request, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = platform?.env?.DB;
		const id = Number(params.tokenId);
		if (!db) return fail(500, { success: false, message: 'Database not available.' });
		const { settings, rules, ruleErrors } = parseTokenForm(await request.formData());
		if (!settings.ok || ruleErrors.length) {
			return fail(400, {
				success: false,
				message: 'Some fields need another look.',
				errors: [...(settings.ok ? [] : settings.errors), ...ruleErrors],
			});
		}
		const done = await updateToken(db, params.serverId, id, settings.value);
		if (done === 'missing') return gone();
		if (done === 'name') {
			return fail(409, {
				success: false,
				message: 'This server already has a token with that name.',
				errors: ['name'],
			});
		}
		if (done !== 'ok')
			return fail(500, { success: false, message: 'Could not save. Try again.' });
		await saveRules(db, params.serverId, id, rules);
		return { success: true, message: 'Saved.' };
	},

	adjust: async (event: any) => {
		const { request, cookies, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = platform?.env?.DB;
		const actor = cookies.get('discord_user_id');
		if (!db || !actor) return fail(401, { success: false, message: 'Not signed in.' });
		const fd = await request.formData();
		const token = await getToken(db, params.serverId, Number(params.tokenId));
		if (!token) return gone();
		const userId = String(fd.get('user') ?? '').trim();
		const mode = String(fd.get('mode'));
		const amount = Number(fd.get('amount'));
		if (!/^\d{17,20}$/.test(userId)) {
			return fail(400, { success: false, message: 'Pick a member.' });
		}
		if (!['give', 'take', 'set'].includes(mode)) {
			return fail(400, { success: false, message: 'Pick give, take or set.' });
		}
		const min = mode === 'set' ? 0 : 1;
		if (!Number.isInteger(amount) || amount < min || amount > LIMITS.maxBalance) {
			return fail(400, { success: false, message: `Enter a whole number from ${min} up.` });
		}
		const result = await adjustBalance(
			db,
			token,
			userId,
			mode as any,
			amount,
			actor,
			String(fd.get('note') ?? '').slice(0, 200) || null
		);
		const botToken = platform?.env?.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
		if (result.applied > 0 && fd.get('announce') === 'on' && botToken) {
			const work = sendAnnouncements(db, botToken, [
				{
					guildId: params.serverId,
					token,
					userId,
					userName: '',
					amount: result.applied,
					before: result.before,
					after: result.after,
					reason: 'manual',
				},
			]);
			if (platform?.context?.waitUntil) platform.context.waitUntil(work);
			else await work;
		}
		return {
			success: true,
			message:
				result.applied === 0
					? 'Nothing changed (already at the limit).'
					: `Done. They now have ${result.after}.`,
		};
	},

	reset: async (event: any) => {
		const { request, cookies, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = platform?.env?.DB;
		const actor = cookies.get('discord_user_id');
		if (!db || !actor) return fail(401, { success: false, message: 'Not signed in.' });
		const token = await getToken(db, params.serverId, Number(params.tokenId));
		if (!token) return gone();
		const fd = await request.formData();
		if (String(fd.get('confirm') ?? '').trim() !== token.name) {
			return fail(400, {
				success: false,
				message: `Type the token's name (${token.name}) to confirm.`,
			});
		}
		await resetToken(db, params.serverId, token.id, actor);
		return { success: true, message: 'Everyone is back to 0. The history is kept.' };
	},

	delete: async (event: any) => {
		const { request, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = platform?.env?.DB;
		if (!db) return fail(500, { success: false, message: 'Database not available.' });
		const token = await getToken(db, params.serverId, Number(params.tokenId));
		if (!token) return gone();
		const fd = await request.formData();
		if (String(fd.get('confirm') ?? '').trim() !== token.name) {
			return fail(400, {
				success: false,
				message: `Type the token's name (${token.name}) to confirm.`,
			});
		}
		await deleteToken(db, params.serverId, token.id);
		throw redirect(303, `/admin/${params.serverId}/tokens`);
	},
};
