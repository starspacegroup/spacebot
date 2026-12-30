import { redirect } from '@sveltejs/kit';
import { safeReturnPath } from '$lib/server/safe-return-path.js';
import { recordSiteEvent } from '$lib/server/site-traffic.js';
import { log } from '$lib/db/logger.js';
import { invalidateGuildCache } from '$lib/discord/guilds.js';
import { upsertUser } from '$lib/db/users.js';
import { notifySuperAdminsOfFirstLogin } from '$lib/server/superadmin-notifications.js';
import { getSessionTtlSeconds } from '$lib/server/session.js';
import { getSessionSecret, issueSessionCookie } from '$lib/server/auth-session.js';
import { fetchWithTimeout } from '$lib/server/outbound.js';
import { loginPath } from '$lib/sign-in-return.js';
import { dev } from '$app/env';

/**
 * Safely get environment variable from platform.env (Cloudflare Workers/Pages)
 * @param {string} name
 * @param {import('@sveltejs/kit').RequestEvent['platform']} platform
 */
function getEnv(name, platform) {
	return (
		platform?.env?.[name] ?? (typeof process !== 'undefined' ? process.env?.[name] : undefined)
	);
}

/**
 * Get the real origin when behind a proxy/tunnel (e.g., Cloudflare Tunnel)
 */
function getOrigin(request, url) {
	// Try x-forwarded-host first, then fall back to host header
	const forwardedHost = request.headers.get('x-forwarded-host') || request.headers.get('host');
	const forwardedProto = request.headers.get('x-forwarded-proto') || 'https';

	// Only use forwarded values if host looks like a real domain (not localhost without tunnel)
	if (
		forwardedHost &&
		!forwardedHost.startsWith('localhost') &&
		!forwardedHost.startsWith('127.')
	) {
		return `${forwardedProto}://${forwardedHost}`;
	}

	return url.origin;
}

/** @type {import('./$types').RequestHandler} */
export async function GET({ request, url, cookies, platform }) {
	const code = url.searchParams.get('code');
	const state = url.searchParams.get('state');
	const error = url.searchParams.get('error');
	const errorDescription = url.searchParams.get('error_description');

	// A failed or cancelled sign-in keeps the page it was for, so a retry lands there.
	const failed = (reason: string) => {
		let returnTo: string | null = null;
		try {
			const wanted = JSON.parse(cookies.get('oauth_flow') || '{}').returnTo;
			if (wanted) returnTo = safeReturnPath(wanted);
		} catch {
			// Unreadable cookie: sign in without a target
		}
		cookies.delete('oauth_flow', { path: '/' });
		return redirect(302, loginPath(returnTo, reason));
	};

	// Handle user cancellation or errors from Discord
	if (error) {
		log.error('OAuth error from Discord:', error, errorDescription);
		throw failed(error);
	}

	if (!code) {
		throw failed('no_code');
	}

	// Verify state parameter for CSRF protection
	const savedState = cookies.get('oauth_state');
	if (!savedState || savedState !== state) {
		cookies.delete('oauth_state', { path: '/' });
		throw failed('invalid_state');
	}
	cookies.delete('oauth_state', { path: '/' });

	// Get the flow type from the saved state
	let flowData = { flow: 'login', returnTo: '/' };
	try {
		const savedFlow = cookies.get('oauth_flow');
		if (savedFlow) {
			flowData = JSON.parse(savedFlow);
		}
	} catch {
		// Use defaults if parsing fails
	}
	cookies.delete('oauth_flow', { path: '/' });

	const CLIENT_ID = getEnv('DISCORD_CLIENT_ID', platform);
	const CLIENT_SECRET = getEnv('DISCORD_CLIENT_SECRET', platform);
	const REDIRECT_URI = `${getOrigin(request, url)}/api/auth/discord/callback`;

	console.log('[OAuth Callback] REDIRECT_URI:', REDIRECT_URI);

	if (!CLIENT_ID || !CLIENT_SECRET) {
		throw redirect(302, loginPath(safeReturnPath(flowData.returnTo), 'config'));
	}

	try {
		// Exchange code for access token
		// This is the critical step for OAuth2 Code Grant - we get the token
		// BEFORE the bot is added to the server (for install flow)
		console.log('[OAuth Callback] Exchanging code for token...');
		const tokenResponse = await fetchWithTimeout('https://discord.com/api/oauth2/token', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
				grant_type: 'authorization_code',
				code: code,
				redirect_uri: REDIRECT_URI,
			}),
		});

		if (!tokenResponse.ok) {
			const errorData = await tokenResponse.text();
			log.error('Token exchange failed:', errorData);
			console.log('[OAuth Callback] Token exchange failed:', errorData);
			throw new Error('Failed to get token');
		}

		const tokenData = await tokenResponse.json();
		console.log('[OAuth Callback] Token received, fetching user info...');

		// Get user info
		const userResponse = await fetchWithTimeout('https://discord.com/api/users/@me', {
			headers: {
				Authorization: `Bearer ${tokenData.access_token}`,
			},
		});

		if (!userResponse.ok) {
			throw new Error('Failed to get user info');
		}

		const userData = await userResponse.json();
		console.log('[OAuth Callback] User info received:', userData.username);

		// Track user login in the database
		const db = (platform as any)?.env?.DB;
		if (db) {
			const adminUserIds = getEnv('ADMIN_USER_IDS', platform) || '';
			const isSuperAdmin = adminUserIds
				.split(',')
				.map((id) => id.trim())
				.filter(Boolean)
				.includes(userData.id);
			try {
				const upsertResult = await upsertUser(db, {
					id: userData.id,
					username: userData.username,
					global_name: userData.global_name || null,
					avatar: userData.avatar || null,
					discriminator: userData.discriminator || '0',
					email: userData.email || null,
					is_superadmin: isSuperAdmin,
				});

				if (upsertResult.success && upsertResult.isNewUser) {
					try {
						await notifySuperAdminsOfFirstLogin(platform, userData);
					} catch (notifyError) {
						log.error(
							'[OAuth] Failed to send first-login DM notification:',
							notifyError
						);
					}
				}
			} catch (err) {
				log.error('[OAuth] Failed to track user login:', err);
			}
		}

		// Determine if we're on a secure connection (behind proxy/tunnel counts as secure)
		const isSecure =
			request.headers.get('x-forwarded-proto') === 'https' || url.protocol === 'https:';
		console.log('[OAuth Callback] isSecure:', isSecure);

		// Configurable session lifetime (SESSION_TTL_SECONDS, default 7 days),
		// applied to the session + profile cookies. The access/refresh tokens
		// keep their Discord-controlled lifetimes below.
		const sessionTtl = getSessionTtlSeconds((name) => getEnv(name, platform));

		// Store full user object for pages that need it
		cookies.set(
			'discord_user',
			JSON.stringify({
				id: userData.id,
				username: userData.username,
				avatar: userData.avatar,
				global_name: userData.global_name,
				discriminator: userData.discriminator,
			}),
			{
				path: '/',
				httpOnly: true,
				secure: isSecure,
				sameSite: 'lax',
				maxAge: sessionTtl, // SESSION_TTL_SECONDS (default 7 days)
			}
		);

		const sessionSecret = getSessionSecret((name) => getEnv(name, platform), dev);
		if (!sessionSecret) {
			log.error('[OAuth] SESSION_SECRET is not configured; refusing to create a session');
			throw redirect(302, loginPath(safeReturnPath(flowData.returnTo), 'auth_failed'));
		}
		await issueSessionCookie(cookies, userData.id, sessionSecret, {
			secure: isSecure,
			maxAge: sessionTtl,
		});

		// Profile copy of the id; authority is sb_session (enforced in hooks.server.ts)
		cookies.set('discord_user_id', userData.id, {
			path: '/',
			httpOnly: true,
			secure: isSecure,
			sameSite: 'lax',
			maxAge: sessionTtl, // SESSION_TTL_SECONDS (default 7 days)
		});

		cookies.set('discord_username', userData.username, {
			path: '/',
			httpOnly: true,
			secure: isSecure,
			sameSite: 'lax',
			maxAge: sessionTtl, // SESSION_TTL_SECONDS (default 7 days)
		});

		// Store avatar hash for profile image
		if (userData.avatar) {
			cookies.set('discord_avatar', userData.avatar, {
				path: '/',
				httpOnly: true,
				secure: isSecure,
				sameSite: 'lax',
				maxAge: sessionTtl,
			});
		}

		// Store global display name if available
		if (userData.global_name) {
			cookies.set('discord_global_name', userData.global_name, {
				path: '/',
				httpOnly: true,
				secure: isSecure,
				sameSite: 'lax',
				maxAge: sessionTtl,
			});
		}

		// Store discriminator for default avatar calculation
		cookies.set('discord_discriminator', userData.discriminator || '0', {
			path: '/',
			httpOnly: true,
			secure: isSecure,
			sameSite: 'lax',
			maxAge: sessionTtl,
		});

		// Store access token for API calls (needed for fetching guilds)
		cookies.set('discord_access_token', tokenData.access_token, {
			path: '/',
			httpOnly: true,
			secure: isSecure,
			sameSite: 'lax',
			maxAge: tokenData.expires_in || 604800,
		});

		if (tokenData.refresh_token) {
			cookies.set('discord_refresh_token', tokenData.refresh_token, {
				path: '/',
				httpOnly: true,
				secure: isSecure,
				sameSite: 'lax',
				maxAge: 60 * 60 * 24 * 30, // 30 days
			});
		}

		// Handle bot installation flow
		if (flowData.flow === 'install' && tokenData.guild) {
			// The token response includes guild info when bot scope is used
			// This confirms the bot was added successfully AFTER we got the token
			const guildInfo = {
				id: tokenData.guild.id,
				name: tokenData.guild.name,
				installedAt: new Date().toISOString(),
				installedBy: userData.id,
			};

			log.debug('Bot installed to guild:', guildInfo);

			// Invalidate guild cache since bot membership changed.
			invalidateGuildCache(cookies);

			// NOTE: We intentionally do NOT persist tokenData.guild into
			// guild_metadata here. The OAuth token's guild object is partial
			// (id/name/icon/features only), and upsertGuildMetadata does an
			// ON CONFLICT DO UPDATE that would overwrite richer fields (owner_id,
			// banner, premium_tier, member counts, channel ids) with nulls on
			// re-install. The gateway + daily metadata sync populate the full
			// record from GET /guilds/{id}; the dashboard's guild list comes from
			// the Discord API, not this table, so nothing is lost by waiting.

			// Funnel counter: one more install finished. A count a day, nothing about who.
			const trafficDb = (platform as any)?.env?.DB;
			if (trafficDb) {
				const write = recordSiteEvent(trafficDb, 'install_done').catch(() => {});
				(platform as any)?.context?.waitUntil?.(write);
			}

			// Redirect to returnTo if set (e.g. upgrade flow), otherwise the installed server dashboard
			const requestedReturn = safeReturnPath(flowData.returnTo);
			const installRedirect =
				requestedReturn !== '/admin' ? requestedReturn : `/admin/${tokenData.guild.id}`;
			throw redirect(302, installRedirect);
		}

		// Standard login flow - redirect to return URL or admin
		const returnTo = safeReturnPath(flowData.returnTo);
		console.log('[OAuth Callback] Login complete, redirecting to:', returnTo);
		throw redirect(302, returnTo);
	} catch (error) {
		if (error?.status === 302) {
			throw error; // Re-throw redirects
		}
		log.error('Auth error:', error);
		throw redirect(302, loginPath(safeReturnPath(flowData.returnTo), 'auth_failed'));
	}
}
