/**
 * Where Google sends the admin back after they approve (or refuse) the connection.
 * Checks, in order: the signed state is genuine and fresh, the PKCE cookie belongs to this browser
 * and matches the state, the signed-in user is the admin who started it and is still a full
 * administrator of that server. Only then does it trade the code for tokens and list the channel.
 */
import { redirect } from '@sveltejs/kit';
import { getEnv } from '$lib/env.js';
import { getSessionSecret } from '$lib/server/auth-session.js';
import { requireFullAdmin } from '$lib/server/release-admin.js';
import { audit } from '$lib/db/releases.js';
import { saveConnection } from '$lib/db/youtube.js';
import { youtubeEnv } from '$lib/server/youtube-service.js';
import { YOUTUBE_SCOPE, exchangeCode, listMyChannels, revokeToken } from '$lib/youtube/google.js';
import { PKCE_COOKIE, challengeOf, verifyState } from '$lib/youtube/oauth-state.js';

export async function GET(event) {
	const { url, cookies, platform } = event;
	const send = (guildId: string, query: string) => {
		throw redirect(303, `/admin/${guildId}/releases/youtube?${query}`);
	};
	const verifier = cookies.get(PKCE_COOKIE) ?? '';
	cookies.delete(PKCE_COOKIE, { path: '/api/youtube' });

	const secret = getSessionSecret((n) => getEnv(n, platform), import.meta.env?.DEV === true);
	const state = secret ? await verifyState(url.searchParams.get('state'), secret) : null;
	if (!state || !verifier || (await challengeOf(verifier)) !== state.cc)
		throw redirect(303, '/admin');
	const guildId = state.gid;
	// The signed-in person must be the one who began this, and still an administrator.
	if (cookies.get('discord_user_id') !== state.uid) throw redirect(303, '/admin');
	const denied = await requireFullAdmin({ cookies, platform, params: { serverId: guildId } });
	if (denied) throw redirect(303, '/admin');

	const db = (platform as any)?.env?.DB;
	const env = youtubeEnv(platform, url.origin);
	if (!db || !env.ok) return send(guildId, 'error=notConfigured');
	if (url.searchParams.get('error')) return send(guildId, 'error=denied');
	const code = url.searchParams.get('code');
	if (!code) return send(guildId, 'error=denied');

	const doFetch = event.fetch ?? fetch;
	let tokens;
	try {
		tokens = await exchangeCode(doFetch, env.google, code, verifier);
	} catch {
		return send(guildId, 'error=exchange');
	}
	// The consent screen lets people untick a permission: without this one nothing works.
	if (!tokens.scope.split(/\s+/).includes(YOUTUBE_SCOPE)) {
		await revokeToken(doFetch, env.google, tokens.refreshToken ?? tokens.accessToken);
		return send(guildId, 'error=scope');
	}
	if (!tokens.refreshToken) {
		await revokeToken(doFetch, env.google, tokens.accessToken);
		return send(guildId, 'error=noRefresh');
	}
	let channels;
	try {
		channels = await listMyChannels(doFetch, env.google, tokens.accessToken);
	} catch {
		await revokeToken(doFetch, env.google, tokens.refreshToken);
		return send(guildId, 'error=channels');
	}
	if (channels.length === 0) {
		await revokeToken(doFetch, env.google, tokens.refreshToken);
		return send(guildId, 'error=noChannel');
	}
	// A token is tied to the channel picked in Google's own chooser; channels.list(mine) returns that one.
	const channel = channels[0];
	const saved = await saveConnection(db, env.key, {
		guildId,
		channel,
		refreshToken: tokens.refreshToken,
		accessToken: tokens.accessToken,
		expiresAt: Math.floor(Date.now() / 1000) + tokens.expiresIn,
		scopes: tokens.scope,
		by: state.uid,
	});
	await audit(db, {
		guildId,
		actorId: state.uid,
		action: 'youtube_connected',
		detail: `${saved.channelTitle} (${saved.channelId})`,
	});
	return send(guildId, 'connected=1');
}
