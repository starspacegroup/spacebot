// Discord profile lookups for the video: a person's picture and display name.

/** The picture Discord shows when someone has not set one. @param {string} userId */
export function defaultAvatarUrl(userId) {
	let index = 0;
	try {
		index = Number((BigInt(userId) >> 22n) % 6n);
	} catch {
		// Not a number: use the first picture.
	}
	return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/**
 * The picture and name to show for a member: their server picture, else their account
 * picture, else Discord's default. A failed lookup gives the default, never an error.
 *
 * @param {{ botToken: string, guildId: string, userId: string, fetch?: typeof fetch }} o
 * @returns {Promise<{ name: string | null, avatar_url: string }>}
 */
export async function lookupProfile({
	botToken,
	guildId,
	userId,
	fetch: doFetch = globalThis.fetch,
}) {
	const fallback = { name: null, avatar_url: defaultAvatarUrl(userId) };
	if (!/^[0-9]{5,25}$/.test(userId) || !/^[0-9]{5,25}$/.test(guildId)) return fallback;
	try {
		const res = await doFetch(
			`https://discord.com/api/v10/guilds/${guildId}/members/${userId}`,
			{
				headers: { Authorization: `Bot ${botToken}` },
				signal: AbortSignal.timeout(10_000),
			}
		);
		if (!res.ok) return fallback;
		const m = /** @type {any} */ (await res.json());
		const name = m?.nick || m?.user?.global_name || m?.user?.username || null;
		if (m?.avatar)
			return {
				name,
				avatar_url: `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${m.avatar}.png?size=256`,
			};
		if (m?.user?.avatar)
			return {
				name,
				avatar_url: `https://cdn.discordapp.com/avatars/${userId}/${m.user.avatar}.png?size=256`,
			};
		return { name, avatar_url: fallback.avatar_url };
	} catch {
		return fallback;
	}
}
