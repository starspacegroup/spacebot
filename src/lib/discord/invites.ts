/**
 * The invites SpaceBot makes for a server, chiefly for the public server browser.
 *
 * Every invite made here is new (`unique`), so Discord's use count on it is the number of
 * people who joined through that one link. Only invites the bot itself made are listed or
 * revoked: a server's other invites are never shown or touched.
 */

const API_BASE = 'https://discord.com/api/v10';

/** Channel types an invite can point at. Categories (4) and threads cannot. */
const INVITABLE_CHANNEL_TYPES = new Set([
	0, // GUILD_TEXT
	2, // GUILD_VOICE
	5, // GUILD_ANNOUNCEMENT
	13, // GUILD_STAGE_VOICE
	15, // GUILD_FORUM
]);

async function discordFetch(botToken: string, path: string, init: Record<string, any> = {}) {
	const { method = 'GET', body, reason } = init;
	const headers: Record<string, string> = {
		Authorization: `Bot ${botToken}`,
		'Content-Type': 'application/json',
	};
	if (reason) headers['X-Audit-Log-Reason'] = reason;

	const res = await fetch(`${API_BASE}${path}`, {
		method,
		headers,
		body: body != null ? JSON.stringify(body) : undefined,
	});

	if (!res.ok) {
		const data: any = await res.json().catch(() => ({}));
		const err: any = new Error(data?.message || `Discord API ${res.status}`);
		err.status = res.status;
		err.code = data?.code;
		throw err;
	}
	return res.status === 204 ? null : res.json();
}

export function inviteUrlFromCode(code: string | null | undefined): string | null {
	const clean = String(code || '').trim();
	return /^[A-Za-z0-9-]{1,64}$/.test(clean) ? `https://discord.gg/${clean}` : null;
}

/**
 * Rank channels for invite creation.
 *
 * Rules and system channels are where a server already points newcomers, so
 * they beat an arbitrary first channel. Everything else falls back to guild
 * order, which mirrors what a human would pick from the channel list.
 */
export function pickInviteChannels(
	channels: Record<string, any>[],
	{
		rulesChannelId,
		systemChannelId,
	}: { rulesChannelId?: string | null; systemChannelId?: string | null } = {}
): Record<string, any>[] {
	const invitable = (channels || []).filter((c) => INVITABLE_CHANNEL_TYPES.has(Number(c?.type)));
	const score = (c: Record<string, any>) => {
		if (rulesChannelId && c.id === rulesChannelId) return 0;
		if (systemChannelId && c.id === systemChannelId) return 1;
		if (Number(c.type) === 0) return 2; // plain text next
		return 3;
	};
	return invitable.sort(
		(a, b) => score(a) - score(b) || Number(a.position ?? 0) - Number(b.position ?? 0)
	);
}

export interface BotInvite {
	code: string;
	url: string;
	channelId: string | null;
	channelName: string | null;
	/** People who joined through this link. Null when Discord does not say. */
	uses: number | null;
	createdAt: string | null;
	/** Null for a link that never expires. */
	expiresAt: string | null;
}

/** Flat, because this codebase's TS config does not narrow a discriminated union. */
export interface InviteResult<T> {
	ok: boolean;
	value?: T;
	status?: number;
	error?: string;
}

const SNOWFLAKE = /^\d{17,20}$/;
const bad = (error: string, status: number) => ({ ok: false, error, status });

/** Discord's own wording ("Missing Access") tells an admin nothing, so say what to do. */
function explain(error: any, needs: string) {
	const status = Number(error?.status || 0);
	if (status === 401) {
		return bad(
			'SpaceBot could not authenticate with Discord. The operator needs to check the bot token.',
			502
		);
	}
	if (status === 403 || status === 404) {
		return bad(`SpaceBot needs the ${needs} permission in this server.`, 409);
	}
	return bad(`Discord refused the request (${error?.message || 'unknown error'}).`, 502);
}

async function botUserId(botToken: string): Promise<string> {
	const me: any = await discordFetch(botToken, '/users/@me');
	return String(me?.id || '');
}

/** This guild's invites that the bot made, newest first. */
export async function listBotInvites(
	botToken: string,
	guildId: string
): Promise<InviteResult<BotInvite[]>> {
	if (!SNOWFLAKE.test(guildId)) return bad('Invalid server id.', 400);
	try {
		const [me, invites] = await Promise.all([
			botUserId(botToken),
			discordFetch(botToken, `/guilds/${guildId}/invites`) as Promise<any>,
		]);
		const ours = ((invites || []) as any[]).filter(
			(i) => me && i?.inviter?.id === me && inviteUrlFromCode(i.code)
		);
		const value = ours.map(toBotInvite);
		value.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
		return { ok: true, value };
	} catch (error) {
		return explain(error, 'Manage Server');
	}
}

function toBotInvite(i: any): BotInvite {
	const maxAge = Number(i.max_age || 0);
	const created = i.created_at ? Date.parse(i.created_at) : NaN;
	return {
		code: String(i.code),
		url: inviteUrlFromCode(i.code)!,
		channelId: i.channel?.id ?? null,
		channelName: i.channel?.name ?? null,
		uses: typeof i.uses === 'number' ? i.uses : null,
		createdAt: i.created_at ?? null,
		expiresAt:
			maxAge > 0 && !Number.isNaN(created)
				? new Date(created + maxAge * 1000).toISOString()
				: null,
	};
}

/** The channels of this guild an invite can point at, best first. */
export async function listInviteChannels(
	botToken: string,
	guildId: string,
	preferred: { rulesChannelId?: string | null; systemChannelId?: string | null } = {}
): Promise<InviteResult<{ id: string; name: string }[]>> {
	if (!SNOWFLAKE.test(guildId)) return bad('Invalid server id.', 400);
	try {
		const channels = (await discordFetch(botToken, `/guilds/${guildId}/channels`)) as any;
		return {
			ok: true,
			value: pickInviteChannels(channels || [], preferred).map((c) => ({
				id: String(c.id),
				name: String(c.name || c.id),
			})),
		};
	} catch (error) {
		return explain(error, 'View Channels');
	}
}

/**
 * Make a new permanent invite. A chosen channel must belong to this guild; with none chosen,
 * the ranked channels are tried in turn and Discord decides which ones the bot may use.
 */
export async function createBotInvite(
	botToken: string,
	guildId: string,
	{
		channelId = null,
		rulesChannelId = null,
		systemChannelId = null,
		maxAttempts = 5,
	}: {
		channelId?: string | null;
		rulesChannelId?: string | null;
		systemChannelId?: string | null;
		maxAttempts?: number;
	} = {}
): Promise<InviteResult<BotInvite>> {
	const channels = await listInviteChannels(botToken, guildId, {
		rulesChannelId,
		systemChannelId,
	});
	if (!channels.ok) return { ok: false, error: channels.error, status: channels.status };
	const candidates = channelId
		? channels.value!.filter((c) => c.id === channelId)
		: channels.value!.slice(0, maxAttempts);
	if (candidates.length === 0) {
		return bad(
			channelId
				? 'That channel is not in this server, or cannot take an invite.'
				: 'This server has no channel an invite can point at.',
			400
		);
	}

	let failure: unknown;
	for (const channel of candidates) {
		try {
			const invite: any = await discordFetch(botToken, `/channels/${channel.id}/invites`, {
				method: 'POST',
				body: { max_age: 0, max_uses: 0, temporary: false, unique: true },
				reason: 'SpaceBot invite made from the dashboard',
			});
			if (inviteUrlFromCode(invite?.code)) {
				return {
					ok: true,
					value: toBotInvite({ channel, ...invite }),
				};
			}
		} catch (error) {
			// No permission on this channel: try the next one.
			failure = error;
		}
	}
	return explain(failure, 'Create Invite');
}

/** Delete one invite the bot made in this guild. Any other code is refused. */
export async function revokeBotInvite(
	botToken: string,
	guildId: string,
	code: string
): Promise<InviteResult<string>> {
	const list = await listBotInvites(botToken, guildId);
	if (!list.ok) return { ok: false, error: list.error, status: list.status };
	if (!list.value!.some((i) => i.code === code)) {
		return bad('SpaceBot did not make that invite in this server.', 404);
	}
	try {
		await discordFetch(botToken, `/invites/${code}`, {
			method: 'DELETE',
			reason: 'Invite deleted from the SpaceBot dashboard',
		});
		return { ok: true, value: code };
	} catch (error) {
		return explain(error, 'Manage Server');
	}
}
