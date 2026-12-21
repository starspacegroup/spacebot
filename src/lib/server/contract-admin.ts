/** Shared by the Contracts admin pages: who may open them, the editor's form, and the service context. */
import { checkContract } from '$lib/contracts/engine.js';
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { getEnv } from '$lib/env.js';
import { getGuildChannels, CHANNEL_TYPES } from '$lib/db/guild-channels.js';
import type { Ctx } from '$lib/server/contract-service.js';

import { featurePageGuard, requireFeature } from './feature-guard.js';

export { requireFullAdmin } from './token-admin.js';

/** The contract list and editor: Administrators, or a role the server picked for contracts. */
export const contractAdminGuard = (event: any) => featurePageGuard(event, 'contracts');
/** An action on a contract: the same rule. */
export const requireContracts = (event: any) => requireFeature(event, 'contracts');
/** A signer as a member without the records role may see it: no IP, browser, name or answers. */
export function redactSigner<T extends Record<string, any>>(s: T): T {
	return {
		...s,
		ip: null,
		userAgent: null,
		signedName: null,
		loginUserId: null,
		values: {},
		renderedText: null,
	};
}
/** Signed-record downloads (certificate, signer list): their own switch. */
export const requireContractRecords = (event: any) => requireFeature(event, 'records');

/** The editor posts its signers and fields as one JSON `payload`, next to the plain inputs. */
export function readContractForm(fd: FormData) {
	let payload: any = {};
	try {
		payload = JSON.parse(String(fd.get('payload') ?? '{}'));
	} catch {
		payload = {};
	}
	return checkContract({
		title: fd.get('title'),
		body: fd.get('body'),
		message: fd.get('message'),
		counterparty: fd.get('counterparty'),
		governingLaw: fd.get('governingLaw'),
		order: fd.get('order'),
		expiryDays: fd.get('expiryDays'),
		reminderDays: fd.get('reminderDays'),
		captureNetwork: fd.get('captureNetwork') === 'on',
		notifyChannelId: fd.get('notifyChannelId'),
		signers: payload.signers,
		fields: payload.fields,
	});
}

/** People to pick from when adding a signer: the member cache, newest names first, bots left out. */
export async function memberOptions(db: any, guildId: string) {
	try {
		const { results } = await db
			.prepare(
				`SELECT user_id, COALESCE(NULLIF(nickname, ''), NULLIF(global_name, ''), username) AS name, username
				 FROM guild_members_cache WHERE guild_id = ? AND COALESCE(is_bot, 0) = 0
				 ORDER BY name COLLATE NOCASE LIMIT 500`
			)
			.bind(guildId)
			.all();
		return (results || []).map((r: any) => ({
			id: String(r.user_id),
			name: String(r.name ?? r.username ?? r.user_id),
			username: String(r.username ?? ''),
		}));
	} catch {
		return [];
	}
}

export async function textChannels(db: any, guildId: string) {
	const channels = await getGuildChannels(db, guildId).catch(() => []);
	return channels
		.filter((c: any) => c.type === CHANNEL_TYPES.TEXT || c.type === CHANNEL_TYPES.ANNOUNCEMENT)
		.map((c: any) => ({ id: String(c.channelId), name: String(c.name) }));
}

export function contractCtx(event: any): Ctx {
	const token = getEnv('DISCORD_BOT_TOKEN', event.platform);
	return {
		db: event.platform?.env?.DB,
		rest: token ? createDiscordRestClient(token) : null,
		origin: event.url.origin,
	};
}

/** A server's name for the certificate and the text a signer sees. */
export function serverNamer(event: any) {
	const token = getEnv('DISCORD_BOT_TOKEN', event.platform);
	const cache = new Map<string, string>();
	return async (guildId: string) => {
		const hit = cache.get(guildId);
		if (hit) return hit;
		let name = 'this server';
		if (token)
			try {
				name =
					((await createDiscordRestClient(token).guilds.fetch(guildId)) as any)?.name ??
					name;
			} catch {
				// the name is only a label
			}
		cache.set(guildId, name);
		return name;
	};
}

/**
 * A contract may only point at this server's own channel, and only message people who are in
 * this server. Returns the problems, empty when fine. The channel and people come from a form,
 * so they are checked here and not trusted.
 */
export async function checkTargets(
	ctx: Ctx,
	guildId: string,
	input: {
		notifyChannelId: string | null;
		signers: { name: string; discordUserId: string | null }[];
	}
): Promise<string[]> {
	const problems: string[] = [];
	if (input.notifyChannelId) {
		const ok = (await textChannels(ctx.db, guildId)).some(
			(c: any) => c.id === input.notifyChannelId
		);
		if (!ok) problems.push('The notify channel is not a text channel of this server.');
	}
	const ids = [...new Set(input.signers.map((s) => s.discordUserId).filter(Boolean) as string[])];
	if (ids.length) {
		const known = new Set((await memberOptions(ctx.db, guildId)).map((m: any) => m.id));
		for (const id of ids) {
			if (known.has(id)) continue;
			let member = false;
			try {
				member = !!(await ctx.rest?.members.fetch(guildId, id));
			} catch {
				member = false;
			}
			if (!member) {
				const who = input.signers.find((s) => s.discordUserId === id)?.name ?? id;
				problems.push(
					`${who} is not a member of this server, so the bot will not message them. Clear the Discord ID and send the link yourself.`
				);
			}
		}
	}
	return problems;
}
