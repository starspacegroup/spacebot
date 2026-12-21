/**
 * Discord Guilds Cache Helper
 *
 * Caches guild data in server memory only. Guild lists decide authorization,
 * so they are never read back from a (client-writable) cookie — the old
 * `cached_*` cookies let anyone claim ADMINISTRATOR on any guild.
 * The cache is stored per-user and has a configurable TTL.
 */

import { dev } from '$app/env';
import { log } from '../db/logger.js';

// Cache TTL in seconds (15 minutes - longer to reduce API calls over tunnel)
const CACHE_TTL = 15 * 60;

// Cache TTL in milliseconds for in-memory cache
const CACHE_TTL_MS = CACHE_TTL * 1000;

// API timeout in milliseconds (5 seconds)
const API_TIMEOUT = 5000;

// Permission constants
const ADMINISTRATOR = BigInt(0x8);
const MANAGE_GUILD = BigInt(0x20);

// In-memory cache for guilds (keyed by a hash of the access token)
/** @type {Map<string, {data: any, timestamp: number}>} */
const memoryCache = new Map();

/**
 * Get from in-memory cache
 * @param {string} key
 * @param {boolean} allowStale - If true, return stale data even if expired
 * @returns {any|null}
 */
function getMemoryCache(key, allowStale = false) {
	const entry = memoryCache.get(key);
	if (!entry) return null;
	if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
		if (allowStale) {
			log.debug(`[Guilds Cache] Returning stale in-memory cache for ${key}`);
			return entry.data;
		}
		memoryCache.delete(key);
		return null;
	}
	return entry.data;
}

/**
 * Set in-memory cache
 * @param {string} key
 * @param {any} data
 */
function setMemoryCache(key, data) {
	memoryCache.set(key, { data, timestamp: Date.now() });

	// Cleanup old entries periodically (keep cache from growing indefinitely)
	if (memoryCache.size > 100) {
		const now = Date.now();
		for (const [k, v] of memoryCache.entries()) {
			if (now - v.timestamp > CACHE_TTL_MS) {
				memoryCache.delete(k);
			}
		}
	}
}

/**
 * Fetch with timeout to prevent hanging requests
 * @param {string} url - URL to fetch
 * @param {RequestInit} options - Fetch options
 * @param {number} timeout - Timeout in milliseconds
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}, timeout = API_TIMEOUT) {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeout);

	try {
		const response = await fetch(url, {
			...options,
			signal: controller.signal,
		});
		return response;
	} finally {
		clearTimeout(timeoutId);
	}
}

/**
 * Lookups already under way, by cache key. A page asks for the same list from several
 * requests at once; they share one call to Discord instead of each making their own, which
 * on a cold server is how a page used to run into Discord's rate limit.
 * @type {Map<string, Promise<any>>}
 */
const inflight = new Map();

function shared(key, work) {
	const running = inflight.get(key);
	if (running) return running;
	const promise = work().finally(() => inflight.delete(key));
	inflight.set(key, promise);
	return promise;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Longest we wait out a rate limit before giving up on the retry. */
const MAX_RETRY_WAIT_MS = 2000;

/**
 * GET a guild list from Discord. A rate limit, a server error or a timeout is tried once
 * more after a short wait; anything else is final.
 * @returns {Promise<any[]|null>} the list, or null when Discord could not be reached
 */
async function fetchGuildList(authorization) {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const response = await fetchWithTimeout(
				'https://discord.com/api/v10/users/@me/guilds',
				{
					headers: { Authorization: authorization },
				}
			);
			if (response.ok) return await response.json();
			if (!RETRY_STATUSES.has(response.status)) {
				log.error('[Guilds Cache] Discord refused the guild list:', response.status);
				return null;
			}
			log.warn('[Guilds Cache] Discord guild list failed, status', response.status);
			const asked = Number(response.headers?.get?.('retry-after')) * 1000;
			const wait = Math.min(
				Number.isFinite(asked) && asked > 0 ? asked : 400,
				MAX_RETRY_WAIT_MS
			);
			if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, wait));
		} catch (error) {
			log.warn('[Guilds Cache] Error fetching guild list:', error);
			if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}
	return null;
}

/**
 * Get user's guilds with caching
 * @param {string} accessToken - Discord OAuth access token
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 * @param {boolean} forceRefresh - Force a refresh from Discord API
 * @returns {Promise<Array>} - Array of guild objects
 */
export async function getUserGuilds(accessToken, cookies, forceRefresh = false) {
	return (await userGuildsOrNull(accessToken, forceRefresh)) ?? [];
}

/**
 * The same list, but null when Discord could not be asked and nothing is remembered. An
 * empty list means "in no servers"; null means "could not tell", and access checks must
 * not treat the two alike (the first is a 403, the second is "try again").
 * @param {string} accessToken
 * @param {boolean} forceRefresh
 * @returns {Promise<Array|null>}
 */
export async function userGuildsOrNull(accessToken, forceRefresh = false) {
	if (!accessToken) return [];
	const cacheKey = `user_guilds_${accessToken}`;
	if (!forceRefresh) {
		const memCached = getMemoryCache(cacheKey);
		if (memCached) return memCached;
	}
	return shared(cacheKey, async () => {
		const guilds = await fetchGuildList(`Bearer ${accessToken}`);
		if (guilds) {
			setMemoryCache(cacheKey, guilds);
			return guilds;
		}
		// Discord is not answering: an older list beats none.
		return getMemoryCache(cacheKey, true);
	});
}

/**
 * Get bot's guilds with caching
 * @param {string} botToken - Discord bot token
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 * @param {boolean} forceRefresh - Force a refresh from Discord API
 * @returns {Promise<Set<string>>} - Set of guild IDs where bot is a member
 */
export async function getBotGuildIds(botToken, cookies, forceRefresh = false) {
	return (await botGuildIdsOrNull(botToken, forceRefresh)) ?? new Set();
}

/**
 * The same set, but null when Discord could not be asked and nothing is remembered.
 * @param {string} botToken
 * @param {boolean} forceRefresh
 * @returns {Promise<Set<string>|null>}
 */
export async function botGuildIdsOrNull(botToken, forceRefresh = false) {
	if (!botToken) return new Set();
	const cacheKey = `bot_guild_ids_${botToken}`;
	if (!forceRefresh) {
		const memCached = getMemoryCache(cacheKey);
		if (memCached) return new Set(memCached);
	}
	const ids = await shared(cacheKey, async () => {
		const guilds = await fetchGuildList(`Bot ${botToken}`);
		if (guilds) {
			const found = guilds.map((g) => g.id);
			setMemoryCache(cacheKey, found);
			return found;
		}
		return getMemoryCache(cacheKey, true);
	});
	return ids ? new Set(ids) : null;
}

/**
 * Get bot's guilds with full details (for superadmins)
 * @param {string} botToken - Discord bot token
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 * @param {boolean} forceRefresh - Force a refresh from Discord API
 * @returns {Promise<Array>} - Array of guild objects with details
 */
export async function getBotGuildsWithDetails(botToken, cookies, forceRefresh = false) {
	if (!botToken) {
		return [];
	}

	const cacheKey = `bot_guilds_details_${botToken}`;
	if (!forceRefresh) {
		const cached = getMemoryCache(cacheKey);
		if (cached) return cached;
	}

	// Fetch from Discord API
	try {
		log.debug('[Guilds Cache] Fetching bot guilds with details from Discord API');
		const response = await fetchWithTimeout('https://discord.com/api/v10/users/@me/guilds', {
			headers: {
				Authorization: `Bot ${botToken}`,
			},
		});

		if (!response.ok) {
			return [];
		}

		const guilds = await response.json();
		const guildsWithDetails = guilds.map((guild) => ({
			id: guild.id,
			name: guild.name,
			icon: guild.icon,
			owner: false,
			botIsInServer: true,
		}));

		setMemoryCache(cacheKey, guildsWithDetails);

		return guildsWithDetails;
	} catch (error) {
		log.error('[Guilds Cache] Error fetching bot guilds with details:', error);
		return [];
	}
}

/**
 * Verify user has admin access to a specific guild
 * Uses cached guild data to avoid redundant API calls
 *
 * @param {string} guildId - The guild ID to check
 * @param {string} accessToken - Discord OAuth access token
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 * @returns {Promise<{authorized: boolean, error?: string, guild?: object}>}
 */
export async function verifyGuildAdmin(guildId, accessToken, cookies) {
	if (!accessToken || !guildId) {
		log.debug('[verifyGuildAdmin] Missing accessToken or guildId');
		return { authorized: false, error: 'Unauthorized' };
	}

	// Dev auth bypass. Two gates, both of which must hold:
	//
	// 1. `dev` is SvelteKit's BUILD-TIME constant — statically false in the
	//    production bundle, so this whole branch is tree-shaken out of prod
	//    rather than standing on a runtime string comparison. (This used to read
	//    `process.env.NODE_ENV !== 'production'`, which is a weak fence: if
	//    `process.env` were ever populated in Workers and NODE_ENV were unset, a
	//    stray DEV_AUTH_BYPASS would have authorized every guild.)
	//
	// 2. The session is a dev-auth session, identified by the mock access token —
	//    the same `dev_mock_token` sentinel the layout and log routes already key
	//    on. Only /dev-login sets it, and that route itself requires
	//    DEV_AUTH_BYPASS=true and 404s in production builds. A real Discord token
	//    in a dev session still goes through the real permission check below.
	//
	// Reading DEV_AUTH_BYPASS here directly is what broke this: `.env` values
	// reach the SvelteKit runtime through `platform.env`, not `process.env`, so
	// under `vite dev` the bypass never engaged and every guild-scoped API 403'd
	// locally with "Guild not found".
	if (dev && accessToken === 'dev_mock_token') {
		const devRole = cookies?.get('dev_auth_role') || 'superadmin';
		if (devRole !== 'admin' && devRole !== 'superadmin') {
			return { authorized: false, error: 'Insufficient permissions' };
		}

		log.debug('[verifyGuildAdmin] DEV MODE - bypassing auth check for guild:', guildId);
		// A dev-auth session has no real Discord guild list to check against, so
		// any guild is allowed — including the fake ones `db:seed:dev` creates.
		return {
			authorized: true,
			guild: {
				id: guildId,
				name: 'Dev Server',
				permissions: '2147483647',
			},
		};
	}

	try {
		const guilds = await getUserGuilds(accessToken, cookies);
		log.debug(
			'[verifyGuildAdmin] getUserGuilds returned',
			guilds.length,
			'guilds, looking for',
			guildId
		);
		const guild = guilds.find((g) => g.id === guildId);

		if (!guild) {
			log.debug(
				'[verifyGuildAdmin] Guild not found in user guilds. Available guild IDs:',
				guilds.map((g) => g.id)
			);
			return { authorized: false, error: 'Guild not found' };
		}

		// Check for admin or manage guild permission
		const permissions = BigInt(guild.permissions);

		if (permissions & ADMINISTRATOR || permissions & MANAGE_GUILD) {
			return { authorized: true, guild };
		}

		return { authorized: false, error: 'Insufficient permissions' };
	} catch (error) {
		log.error('[Guilds Cache] Guild verification error:', error);
		return { authorized: false, error: 'Verification failed' };
	}
}

/**
 * Verify user has access to a guild (with bot presence check)
 * Includes superadmin bypass and bot guild membership verification
 * Uses cached guild data to avoid redundant API calls
 *
 * @param {string} guildId - The guild ID to check
 * @param {string} accessToken - Discord OAuth access token
 * @param {string} botToken - Discord bot token
 * @param {string} adminUserIds - Comma-separated list of superadmin user IDs
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 * @returns {Promise<{hasAccess: boolean, isSuperAdmin?: boolean, reason?: string}>}
 */
export async function verifyGuildAccess(guildId, accessToken, botToken, adminUserIds, cookies) {
	if (!accessToken) return { hasAccess: false };

	try {
		// Fetch user info (not cached as it's user-specific metadata)
		const userResponse = await fetchWithTimeout('https://discord.com/api/users/@me', {
			headers: { Authorization: `Bearer ${accessToken}` },
		});

		if (!userResponse.ok) return { hasAccess: false };
		const user = await userResponse.json();

		// Check if superadmin
		const superAdminIds = (adminUserIds || '').split(',').map((id) => id.trim());
		if (superAdminIds.includes(user.id)) {
			return { hasAccess: true, isSuperAdmin: true };
		}

		// Fetch user's guilds (cached)
		const guilds = await getUserGuilds(accessToken, cookies);

		// Find the requested guild
		const guild = guilds.find((g) => g.id === guildId);
		if (!guild) return { hasAccess: false };

		// Check permissions
		const permissions = BigInt(guild.permissions);
		const hasAdmin =
			guild.owner ||
			(permissions & ADMINISTRATOR) !== 0n ||
			(permissions & MANAGE_GUILD) !== 0n;

		if (!hasAdmin) return { hasAccess: false };

		// Verify bot is in the guild (cached)
		const botGuildIds = await getBotGuildIds(botToken, cookies);
		if (botGuildIds.size > 0 && !botGuildIds.has(guildId)) {
			return { hasAccess: false, reason: 'Bot not in guild' };
		}

		return { hasAccess: true };
	} catch (error) {
		log.error('[Guilds Cache] Error verifying guild access:', error);
		return { hasAccess: false };
	}
}

/**
 * Filter guilds where user has admin permissions
 * @param {Array} guilds - Array of guild objects
 * @returns {Array} - Filtered array of admin guilds
 */
export function filterAdminGuilds(guilds) {
	const filtered = guilds
		.filter((guild) => {
			const permissions = BigInt(guild.permissions);
			const isAdmin =
				guild.owner ||
				(permissions & ADMINISTRATOR) !== 0n ||
				(permissions & MANAGE_GUILD) !== 0n;
			return isAdmin;
		})
		.map((guild) => ({
			id: guild.id,
			name: guild.name,
			icon: guild.icon,
			owner: guild.owner,
		}));

	log.debug(
		'[Guilds Cache] filterAdminGuilds: Filtered',
		guilds.length,
		'to',
		filtered.length,
		'admin guilds'
	);
	return filtered;
}

/**
 * Check if user has full Administrator permission for a guild
 * @param {object} guild - Guild object with permissions
 * @returns {boolean} - True if user has ADMINISTRATOR permission or is owner
 */
export function hasFullAdminPermission(guild) {
	if (!guild) return false;
	if (guild.owner) return true;

	const permissions = BigInt(guild.permissions || 0);
	return (permissions & ADMINISTRATOR) !== 0n;
}

/**
 * Invalidate all guild caches (call after bot install/uninstall)
 * @param {import('@sveltejs/kit').Cookies} cookies - SvelteKit cookies
 */
export function invalidateGuildCache(cookies) {
	log.debug('[Guilds Cache] Invalidating all guild caches');

	// Clear cookie caches
	cookies.delete('cached_user_guilds', { path: '/' });
	cookies.delete('cached_bot_guild_ids', { path: '/' });
	cookies.delete('cached_bot_guilds_details', { path: '/' });

	// Clear in-memory cache entirely to ensure fresh data on next request
	memoryCache.clear();
}
