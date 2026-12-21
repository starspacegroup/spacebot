import { fail, redirect } from '@sveltejs/kit';
import { createToken } from '$lib/db/tokens.js';
import { parseTokenForm, requireFullAdmin, tokenAdminGuard } from '$lib/server/token-admin.js';
import { LIMITS } from '$lib/tokens/engine.js';

export async function load(event: any) {
	const { guild } = await tokenAdminGuard(event);
	return { serverId: event.params.serverId, guild, token: null, limits: LIMITS, tab: 'settings' };
}

export const actions = {
	save: async (event: any) => {
		const { request, cookies, platform, params } = event;
		const denied = await requireFullAdmin(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const userId = cookies.get('discord_user_id');
		const db = platform?.env?.DB;
		if (!userId || !db) return fail(401, { success: false, message: 'Not signed in.' });
		const { settings, rules, ruleErrors } = parseTokenForm(await request.formData());
		if (!settings.ok || ruleErrors.length) {
			return fail(400, {
				success: false,
				message: 'Some fields need another look.',
				errors: [...(settings.ok ? [] : settings.errors), ...ruleErrors],
			});
		}
		const made = await createToken(db, params.serverId, settings.value, rules, userId);
		if (!made.ok) {
			const message =
				made.error === 'limit'
					? `A server can have ${LIMITS.tokensPerServer} tokens.`
					: made.error === 'name'
						? 'This server already has a token with that name.'
						: 'Could not save. Try again.';
			return fail(made.error === 'failed' ? 500 : 409, {
				success: false,
				message,
				errors: made.error === 'name' ? ['name'] : [],
			});
		}
		throw redirect(303, `/admin/${params.serverId}/tokens/${made.id}?created=1`);
	},
};
