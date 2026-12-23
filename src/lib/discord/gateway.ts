/**
 * Discord Gateway Bot Service
 * Captures all Discord events and logs them to the database
 * Processes automations when events are triggered
 *
 * This runs as a separate process alongside the SvelteKit app
 * Start with: bun src/lib/discord/gateway.js
 * Production: pm2 start ecosystem.config.cjs
 */

import { sampleHostStats } from '../server/host-stats.js';
import { channelLogLine } from './log-channel-line.js';
import 'dotenv/config';
import { loadSecrets } from '../secrets.js';
import { escapeDiscordMarkdown, findGuildMatches } from './markdown.js';
await loadSecrets();
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	AuditLogEvent,
	Client,
	Events,
	GatewayIntentBits,
	GuildMemberFlags,
	MessageType,
	Partials,
	PermissionFlagsBits,
} from 'discord.js';
import { log } from '../log.js';
import { MAX_SCAN, bulkChunks, planCleanup } from '../server/voice-chat-cleanup.js';
import { couldBeAMove, isDefineReaction, stripBotMention } from '../server/shiritori.js';

/**
 * discord.js retries a send that times out (15s default), and Discord may have
 * created the first message already. A nonce with enforceNonce makes Discord
 * drop the retried duplicate; the retry reuses the same body, so the same nonce.
 */
function sendNonce() {
	return { nonce: randomUUID().replaceAll('-', '').slice(0, 25), enforceNonce: true };
}
import { buildLiveVoiceSnapshot } from '../db/live-voice.js';
import { generateChatResponse, isAIEnabled } from '../ai/chat.js';
import { resolveTargetUser } from '../automation/engine.js';
import {
	deleteUserMessages,
	deleteMessagesByUser,
	deleteMentionedMessages,
} from '../automation/message-delete.js';
import { fetchSignedWidgetPng, resolveWidgetOrigin } from '../stats-widget-delivery.js';
import { verifyLiveUpdateAccess } from '../live-updates.js';

// For local development, we'll use a REST endpoint to log events
const API_BASE = process.env.API_BASE || process.env.APP_URL || 'http://localhost:4269';
const SCREENSHOT_REQUEST_RE =
	/\b(screenshot|screen\s*shot|screen\s*capture|capture\s+(?:the\s+)?screen)\b/i;

const ORIGINAL_CONSOLE = {
	log: console.log.bind(console),
	info: console.info.bind(console),
	warn: console.warn.bind(console),
	error: console.error.bind(console),
	debug: console.debug.bind(console),
};

// Doubles as the gateway's liveness heartbeat, so this is a 24/7 request loop
// against D1-backed config. 15s keeps toggling log capture from the superadmin
// UI feeling immediate without hammering the database three times a minute.
const GATEWAY_LOG_CONFIG_SYNC_MS = 15_000;
const GATEWAY_LOG_FLUSH_MS = 1_500;
const GATEWAY_LOG_BATCH_SIZE = 50;
const GATEWAY_LOG_MAX_QUEUE = 500;
const GATEWAY_VERSION = process.env.GATEWAY_RUNTIME_VERSION || '2026.05.27.1';
const GATEWAY_SELF_UPDATE_COMMAND =
	process.env.GATEWAY_SELF_UPDATE_COMMAND || 'git pull && bun run gateway';
const GATEWAY_SELF_UPDATE_WORKDIR = process.env.GATEWAY_SELF_UPDATE_WORKDIR || process.cwd();
const VOICE_SESSION_RECONCILE_COOLDOWN_MS = 60_000;
const VOICE_SESSION_POLL_INTERVAL_MS = 60_000;
const WORKERS_AI_MODEL_CONFIG_CACHE_MS = 0;
const MESSAGE_PURGE_SETTINGS_CACHE_MS = 30_000;

let gatewayLogCaptureEnabled = false;
let gatewayLogQueue = [];
let gatewayLogFlushTimer = null;
let gatewayLogConfigPoll = null;
let gatewayLogFlushInFlight = false;
let gatewayConsoleCaptureInstalled = false;
let gatewayUpdateInFlight = false;
let gatewayAttemptedVersionLocal = null;
let lastVoiceSessionReconcileAt = 0;
let voiceSessionReconcileInFlight = false;
let voiceSessionPollTimer = null;
let cachedWorkersAIModelConfig = null;
let cachedMessagePurgeMaxScan = null;
const liveUpdateClientsByGuild = new Map();

function parseVersionParts(value) {
	if (typeof value !== 'string') return [];
	return value
		.trim()
		.split(/[^0-9]+/)
		.filter(Boolean)
		.map((part) => Number.parseInt(part, 10))
		.filter((part) => Number.isFinite(part));
}

function compareVersionStrings(left, right) {
	const leftParts = parseVersionParts(left);
	const rightParts = parseVersionParts(right);
	const length = Math.max(leftParts.length, rightParts.length);

	for (let i = 0; i < length; i += 1) {
		const leftValue = leftParts[i] ?? 0;
		const rightValue = rightParts[i] ?? 0;
		if (leftValue > rightValue) return 1;
		if (leftValue < rightValue) return -1;
	}

	return 0;
}

async function persistGatewayUpdateAttempt(targetVersion, status = 'started', errorText = null) {
	const token = process.env.DISCORD_BOT_TOKEN;
	if (!token) return;

	try {
		await fetch(`${API_BASE}/api/gateway/logs`, {
			method: 'PUT',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${token}`,
			},
			body: JSON.stringify({
				type: 'gateway_update_attempt',
				targetVersion,
				gatewayVersion: GATEWAY_VERSION,
				status,
				command: GATEWAY_SELF_UPDATE_COMMAND,
				error: errorText,
			}),
		});
	} catch {
		// Best effort only; we still keep local guards to prevent loops.
	}
}

async function triggerGatewaySelfUpdate(targetVersion) {
	if (!targetVersion || gatewayUpdateInFlight) return;

	gatewayUpdateInFlight = true;
	gatewayAttemptedVersionLocal = targetVersion;

	await persistGatewayUpdateAttempt(targetVersion, 'started', null);

	try {
		const child = spawn(GATEWAY_SELF_UPDATE_COMMAND, {
			cwd: GATEWAY_SELF_UPDATE_WORKDIR,
			shell: true,
			detached: true,
			stdio: 'ignore',
		});
		child.unref();

		log.warn(
			`[GatewayUpdate] Frontend requires ${targetVersion}; current gateway ${GATEWAY_VERSION}. ` +
				`Launching one-shot self-update command: ${GATEWAY_SELF_UPDATE_COMMAND}`
		);

		setTimeout(() => {
			gracefulShutdown('SELF_UPDATE');
		}, 500);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.error(`[GatewayUpdate] Failed to start self-update command: ${message}`);
		await persistGatewayUpdateAttempt(targetVersion, 'spawn_failed', message);
	}
}

function maybeScheduleGatewayUpdate(gatewayUpdate) {
	const targetVersion =
		typeof gatewayUpdate?.requiredVersion === 'string'
			? gatewayUpdate.requiredVersion.trim()
			: '';
	if (!targetVersion) return;

	if (compareVersionStrings(targetVersion, GATEWAY_VERSION) <= 0) return;

	const attemptedTarget =
		typeof gatewayUpdate?.lastAttempt?.targetVersion === 'string'
			? gatewayUpdate.lastAttempt.targetVersion.trim()
			: '';

	if (attemptedTarget === targetVersion || gatewayAttemptedVersionLocal === targetVersion) {
		return;
	}

	void triggerGatewaySelfUpdate(targetVersion);
}

function getLiveUpdateSecret() {
	return process.env.INTERNAL_API_KEY || process.env.DISCORD_BOT_TOKEN || '';
}

function writeSseEvent(res, eventName, payload) {
	res.write(`event: ${eventName}\n`);
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function registerLiveUpdateClient(guildId, res) {
	if (!liveUpdateClientsByGuild.has(guildId)) {
		liveUpdateClientsByGuild.set(guildId, new Set());
	}

	liveUpdateClientsByGuild.get(guildId).add(res);
}

function unregisterLiveUpdateClient(guildId, res) {
	const clients = liveUpdateClientsByGuild.get(guildId);
	if (!clients) {
		return;
	}

	clients.delete(res);
	if (clients.size === 0) {
		liveUpdateClientsByGuild.delete(guildId);
	}
}

function broadcastLiveUpdate(guildId, eventName, payload) {
	const clients = liveUpdateClientsByGuild.get(guildId);
	if (!clients || clients.size === 0) {
		return;
	}

	for (const client of [...clients]) {
		try {
			writeSseEvent(client, eventName, payload);
		} catch {
			unregisterLiveUpdateClient(guildId, client);
			try {
				client.end();
			} catch {
				// noop
			}
		}
	}
}

function safeJsonStringify(value) {
	const seen = new WeakSet();

	return JSON.stringify(value, (key, current) => {
		if (current instanceof Error) {
			return {
				name: current.name,
				message: current.message,
				stack: current.stack,
			};
		}

		if (typeof current === 'bigint') {
			return String(current);
		}

		if (typeof current === 'object' && current !== null) {
			if (seen.has(current)) {
				return '[Circular]';
			}
			seen.add(current);
		}

		return current;
	});
}

function stringifyGatewayLogValue(value) {
	if (value instanceof Error) {
		return value.stack || `${value.name}: ${value.message}`;
	}

	if (typeof value === 'string') {
		return value;
	}

	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
		return String(value);
	}

	if (value === undefined) {
		return 'undefined';
	}

	if (value === null) {
		return 'null';
	}

	try {
		return safeJsonStringify(value) || String(value);
	} catch {
		return String(value);
	}
}

function formatGatewayLogMessage(args) {
	const message = args
		.map((arg) => stringifyGatewayLogValue(arg))
		.join(' ')
		.trim();
	if (message.length <= 8000) {
		return message;
	}
	return `${message.slice(0, 7997)}...`;
}

async function getWorkersAIModelConfig() {
	const now = Date.now();
	if (
		cachedWorkersAIModelConfig &&
		now - cachedWorkersAIModelConfig.cachedAt < WORKERS_AI_MODEL_CONFIG_CACHE_MS
	) {
		return cachedWorkersAIModelConfig.value;
	}

	const botToken = process.env.DISCORD_BOT_TOKEN;
	if (!botToken) {
		return null;
	}

	try {
		const response = await fetch(`${API_BASE}/api/gateway/workers-ai/models`, {
			headers: { Authorization: `Bot ${botToken}` },
		});

		if (!response.ok) {
			log.warn(`[AI] Failed to fetch Workers AI model config: ${response.status}`);
			return null;
		}

		const payload = await response.json();
		const modelConfig = payload?.modelConfig;
		if (!modelConfig || typeof modelConfig !== 'object') {
			return null;
		}

		cachedWorkersAIModelConfig = {
			cachedAt: now,
			value: modelConfig,
		};

		return modelConfig;
	} catch (error) {
		log.warn(`[AI] Could not load Workers AI model config: ${error.message}`);
		return null;
	}
}

/**
 * The gateway has no direct D1, so it reads the superadmin message-lookback cap
 * over HTTP (short-cached). Returns the max messages a delete action may scan in
 * one run — the same knob the edge and durable purge honour. Falls back to the
 * default (33 batches × 100) when the API is unreachable, so deletes still work.
 */
async function getMessagePurgeMaxScan() {
	const now = Date.now();
	if (
		cachedMessagePurgeMaxScan &&
		now - cachedMessagePurgeMaxScan.cachedAt < MESSAGE_PURGE_SETTINGS_CACHE_MS
	) {
		return cachedMessagePurgeMaxScan.value;
	}

	const fallback = 33 * 100;
	const botToken = process.env.DISCORD_BOT_TOKEN;
	if (!botToken) return fallback;

	try {
		const response = await fetch(`${API_BASE}/api/gateway/message-purge-settings`, {
			headers: { Authorization: `Bot ${botToken}` },
		});
		if (!response.ok) {
			log.warn(`[Automation] Failed to fetch purge settings: ${response.status}`);
			return fallback;
		}
		const payload = await response.json();
		const maxBatches = Number(payload?.maxBatches) || 33;
		const value = maxBatches * 100;
		cachedMessagePurgeMaxScan = { cachedAt: now, value };
		return value;
	} catch (error) {
		log.warn(`[Automation] Could not load purge settings: ${error.message}`);
		return fallback;
	}
}

function clearGatewayLogFlushTimer() {
	if (gatewayLogFlushTimer) {
		clearTimeout(gatewayLogFlushTimer);
		gatewayLogFlushTimer = null;
	}
}

function scheduleGatewayLogFlush() {
	if (!gatewayLogCaptureEnabled || gatewayLogQueue.length === 0 || gatewayLogFlushTimer) {
		return;
	}

	gatewayLogFlushTimer = setTimeout(() => {
		gatewayLogFlushTimer = null;
		void flushGatewayLogs();
	}, GATEWAY_LOG_FLUSH_MS);
}

function enqueueGatewayLog(level, args) {
	if (!gatewayLogCaptureEnabled) {
		return;
	}

	const message = formatGatewayLogMessage(args);
	if (!message) {
		return;
	}

	gatewayLogQueue.push({
		level,
		message,
		source: 'gateway',
		logged_at: new Date().toISOString(),
	});

	if (gatewayLogQueue.length > GATEWAY_LOG_MAX_QUEUE) {
		gatewayLogQueue = gatewayLogQueue.slice(-GATEWAY_LOG_MAX_QUEUE);
	}

	scheduleGatewayLogFlush();
}

async function flushGatewayLogs() {
	if (!gatewayLogCaptureEnabled || gatewayLogFlushInFlight || gatewayLogQueue.length === 0) {
		return;
	}

	const token = process.env.DISCORD_BOT_TOKEN;
	if (!token) {
		return;
	}

	const batch = gatewayLogQueue.splice(0, GATEWAY_LOG_BATCH_SIZE);
	gatewayLogFlushInFlight = true;

	try {
		const response = await fetch(`${API_BASE}/api/gateway/logs`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${token}`,
			},
			body: JSON.stringify({ entries: batch }),
		});

		if (!response.ok) {
			gatewayLogQueue = [...batch, ...gatewayLogQueue].slice(-GATEWAY_LOG_MAX_QUEUE);
		}
	} catch {
		gatewayLogQueue = [...batch, ...gatewayLogQueue].slice(-GATEWAY_LOG_MAX_QUEUE);
	} finally {
		gatewayLogFlushInFlight = false;

		if (gatewayLogCaptureEnabled && gatewayLogQueue.length > 0) {
			scheduleGatewayLogFlush();
		}
	}
}

function setGatewayLogCaptureEnabled(enabled) {
	if (gatewayLogCaptureEnabled === enabled) {
		return;
	}

	gatewayLogCaptureEnabled = enabled;

	if (!enabled) {
		gatewayLogQueue = [];
		clearGatewayLogFlushTimer();
	} else {
		enqueueGatewayLog('info', [
			`[GatewayLogs] Capture enabled on ${new Date().toISOString()} via ${API_BASE}`,
		]);

		if (gatewayLogQueue.length > 0) {
			scheduleGatewayLogFlush();
		}
	}

	ORIGINAL_CONSOLE.info(`[GatewayLogs] Capture ${enabled ? 'enabled' : 'disabled'}`);
}

async function syncGatewayLogCaptureSetting() {
	const token = process.env.DISCORD_BOT_TOKEN;
	if (!token) {
		return;
	}

	try {
		const response = await fetch(`${API_BASE}/api/gateway/logs`, {
			headers: {
				Authorization: `Bot ${token}`,
			},
		});

		if (!response.ok) {
			return;
		}

		const result = await response.json();
		setGatewayLogCaptureEnabled(result.enabled === true);
		maybeScheduleGatewayUpdate(result.gatewayUpdate);
	} catch {
		// Best effort only. The gateway should keep running even if log sync fails.
	}
}

function installGatewayConsoleCapture() {
	if (gatewayConsoleCaptureInstalled) {
		return;
	}

	gatewayConsoleCaptureInstalled = true;

	for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
		const original = ORIGINAL_CONSOLE[level];
		console[level] = (...args) => {
			original(...args);
			enqueueGatewayLog(level, args);
		};
	}
}

function startGatewayLogStreaming() {
	installGatewayConsoleCapture();

	if (gatewayLogConfigPoll) {
		clearInterval(gatewayLogConfigPoll);
	}

	void syncGatewayLogCaptureSetting();
	gatewayLogConfigPoll = setInterval(() => {
		void syncGatewayLogCaptureSetting();
	}, GATEWAY_LOG_CONFIG_SYNC_MS);
}

/**
 * User DM session storage
 * Tracks selected server, conversation state, and pending operations per user
 * Map<userId, {
 *   selectedGuildId: string | null,
 *   selectedGuildName: string | null,
 *   lastMessageAt: number,
 *   pendingEvents: Object | null,  // Stores events awaiting confirmation
 *   conversationHistory: Array<{role: string, content: string}>  // Recent conversation history for AI context
 * }>
 */
const userSessions = new Map();

// Session timeout - clear after 24 hours of inactivity
const SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

// Pending events timeout - clear after 10 minutes
const PENDING_EVENTS_TIMEOUT_MS = 10 * 60 * 1000;

// Max conversation history to retain (messages, not turns)
const MAX_HISTORY_MESSAGES = 20;

/**
 * Get or create a user's DM session
 * @param {string} userId - Discord user ID
 * @returns {Object} Session object
 */
function getUserSession(userId) {
	let session = userSessions.get(userId);
	const now = Date.now();

	// Create new session if doesn't exist or expired
	if (!session || now - session.lastMessageAt > SESSION_TIMEOUT_MS) {
		session = {
			selectedGuildId: null,
			selectedGuildName: null,
			lastMessageAt: now,
			pendingEvents: null,
			conversationHistory: [],
		};
		userSessions.set(userId, session);
	} else {
		session.lastMessageAt = now;

		// Clear pending events if they've expired
		if (
			session.pendingEvents &&
			now - session.pendingEvents.createdAt > PENDING_EVENTS_TIMEOUT_MS
		) {
			session.pendingEvents = null;
		}

		// Initialize conversationHistory if missing (for older sessions)
		if (!session.conversationHistory) {
			session.conversationHistory = [];
		}
	}

	return session;
}

/**
 * Add message to conversation history
 * @param {string} userId - Discord user ID
 * @param {string} role - 'user' or 'assistant'
 * @param {string} content - Message content
 */
function addToConversationHistory(userId, role, content) {
	const session = getUserSession(userId);
	session.conversationHistory.push({ role, content });

	// Trim to max length
	if (session.conversationHistory.length > MAX_HISTORY_MESSAGES) {
		session.conversationHistory = session.conversationHistory.slice(-MAX_HISTORY_MESSAGES);
	}
}

/**
 * Store pending events for user confirmation
 * @param {string} userId - Discord user ID
 * @param {Object} pendingData - The pending events data
 */
export function setPendingEvents(userId, pendingData) {
	const session = getUserSession(userId);
	session.pendingEvents = {
		...pendingData,
		createdAt: Date.now(),
	};
	log.info(`[DM] Stored ${pendingData.events?.length || 1} pending event(s) for user ${userId}`);
}

/**
 * Get pending events for a user
 * @param {string} userId - Discord user ID
 * @returns {Object|null} Pending events data or null
 */
export function getPendingEvents(userId) {
	const session = getUserSession(userId);
	const now = Date.now();

	// Check if pending events exist and haven't expired
	if (
		session.pendingEvents &&
		now - session.pendingEvents.createdAt <= PENDING_EVENTS_TIMEOUT_MS
	) {
		return session.pendingEvents;
	}

	// Clear expired pending events
	if (session.pendingEvents) {
		session.pendingEvents = null;
	}

	return null;
}

/**
 * Clear pending events for a user
 * @param {string} userId - Discord user ID
 */
export function clearPendingEvents(userId) {
	const session = getUserSession(userId);
	session.pendingEvents = null;
	log.info(`[DM] Cleared pending events for user ${userId}`);
}

/**
 * Ask the edge app to DM the superadmins who opted into this alert. The
 * gateway has no database, so it only reports what happened; who hears about it
 * is decided there. Fire and forget: a failed alert must never disturb the event.
 */
async function raiseSuperadminAlert(category, guild) {
	try {
		await fetch(`${API_BASE}/api/superadmin/alerts/notify`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				category,
				guild: { id: guild.id, name: guild.name, memberCount: guild.memberCount },
			}),
		});
	} catch (error) {
		log.warn(`[Alerts] Could not raise ${category} for ${guild.id}: ${error.message}`);
	}
}

/**
 * Check if a user is a superadmin (defined in ADMIN_USER_IDS env var)
 * @param {string} userId - Discord user ID
 * @returns {boolean}
 */
function checkIsSuperAdmin(userId) {
	if (!userId) return false;

	const adminUserIds = process.env.ADMIN_USER_IDS || '';
	const superAdminIdList = adminUserIds
		.split(',')
		.map((id) => id.trim())
		.filter(Boolean);

	return superAdminIdList.includes(userId);
}

/**
 * Update user's selected server
 * @param {string} userId - Discord user ID
 * @param {string|null} guildId - Selected guild ID (null to clear)
 * @param {string|null} guildName - Selected guild name
 */
function setUserSelectedGuild(userId, guildId, guildName) {
	const session = getUserSession(userId);
	session.selectedGuildId = guildId;
	session.selectedGuildName = guildName;
	log.info(`[DM] User ${userId} selected server: ${guildName || 'none'} (${guildId || 'none'})`);
}

/**
 * Parse server selection from user message
 * Supports:
 * - "switch to <server>"
 * - "use server <server>"
 * - "select <server>"
 * - "server: <server>"
 * @param {string} message - User's message
 * @param {Object[]} managedGuilds - Guilds user can select from
 * @returns {{matched: boolean, guildId?: string, guildName?: string}}
 */
function parseServerSelection(message, managedGuilds) {
	const lowerMessage = message.toLowerCase().trim();

	// Check for list servers command
	if (
		lowerMessage === 'list servers' ||
		lowerMessage === 'show servers' ||
		lowerMessage === 'my servers'
	) {
		return { matched: true, listServers: true };
	}

	// Patterns for selecting a server
	const patterns = [
		/^(?:switch\s+to|use\s+server|select(?:\s+server)?|server:)\s+(.+)$/i,
		/^(?:set\s+server\s+(?:to\s+)?)(.+)$/i,
	];

	let serverNameQuery = null;

	for (const pattern of patterns) {
		const match = message.match(pattern);
		if (match) {
			serverNameQuery = match[1].trim();
			break;
		}
	}

	if (!serverNameQuery) {
		return { matched: false };
	}

	// Tiered matching (id → exact → punctuation-insensitive → contains) so a
	// name like "*Space" resolves whether or not the user typed the asterisk.
	// The previous `.find()` returned the FIRST partial hit, which silently
	// picked one of "Space Station"/"Space Camp" by array order — switching the
	// user to a server they did not ask for, with no indication anything was
	// ambiguous.
	const candidates = findGuildMatches(managedGuilds, serverNameQuery);

	if (candidates.length === 1) {
		return { matched: true, guildId: candidates[0].id, guildName: candidates[0].name };
	}

	if (candidates.length > 1) {
		return {
			matched: true,
			ambiguous: true,
			query: serverNameQuery,
			candidates: candidates.map((g) => ({ id: g.id, name: g.name })),
		};
	}

	// Server selection was attempted but no match found
	return { matched: true, notFound: true, query: serverNameQuery };
}

// Store reference to the client for automation execution
let discordClient = null;

/**
 * Resolve a number value from action config
 * Supports static values or command option references (option:<optionName>)
 * @param {string|number} configValue - The config value (static or option ref)
 * @param {Object} event - The event data (contains option values)
 * @param {number|null} defaultValue - Default value if not resolvable
 * @returns {number|null} - The resolved number or default
 */
function resolveNumberValue(configValue, event, defaultValue = null) {
	if (configValue === undefined || configValue === null || configValue === '') {
		return defaultValue;
	}
	if (typeof configValue === 'number') {
		return configValue;
	}
	if (typeof configValue === 'string') {
		if (configValue.startsWith('option:')) {
			const optionName = configValue.substring(7);
			if (event.options?.[optionName] !== undefined) {
				const val = parseFloat(event.options[optionName]);
				return isNaN(val) ? defaultValue : val;
			}
			if (event[`option_${optionName}`] !== undefined) {
				const val = parseFloat(event[`option_${optionName}`]);
				return isNaN(val) ? defaultValue : val;
			}
			return defaultValue;
		}
		const parsed = parseFloat(configValue);
		return isNaN(parsed) ? defaultValue : parsed;
	}
	return defaultValue;
}

/**
 * Check if a user is a manager of any guild the bot is in
 * A manager has MANAGE_GUILD or ADMINISTRATOR permissions
 * @param {Client} client - Discord client
 * @param {string} userId - User ID to check
 * @returns {Promise<{isManager: boolean, managedGuilds: Array}>}
 */
async function checkUserIsManager(client, userId) {
	const managedGuilds = [];

	for (const guild of client.guilds.cache.values()) {
		try {
			// Try to fetch the member from this guild
			const member = await guild.members.fetch(userId).catch(() => null);

			if (member) {
				// Check all relevant permissions
				const hasManageGuild = member.permissions.has(PermissionFlagsBits.ManageGuild);
				const hasAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
				const isOwner = guild.ownerId === userId;

				// Additional permissions the AI should know about
				const hasManageChannels = member.permissions.has(
					PermissionFlagsBits.ManageChannels
				);
				const hasManageRoles = member.permissions.has(PermissionFlagsBits.ManageRoles);
				const hasManageMessages = member.permissions.has(
					PermissionFlagsBits.ManageMessages
				);
				const hasKickMembers = member.permissions.has(PermissionFlagsBits.KickMembers);
				const hasBanMembers = member.permissions.has(PermissionFlagsBits.BanMembers);
				const hasManageWebhooks = member.permissions.has(
					PermissionFlagsBits.ManageWebhooks
				);
				const hasManageEvents = member.permissions.has(PermissionFlagsBits.ManageEvents);

				if (hasManageGuild || hasAdmin || isOwner) {
					// Count members in voice channels and get voice channel details
					let voiceMemberCount = 0;
					const voiceChannels = [];
					for (const channel of guild.channels.cache.values()) {
						if (channel.isVoiceBased() && channel.members) {
							const membersInChannel = channel.members.size;
							if (membersInChannel > 0) {
								voiceMemberCount += membersInChannel;
								voiceChannels.push({
									name: channel.name,
									memberCount: membersInChannel,
									members: channel.members
										.map((m) => m.user.username)
										.slice(0, 10), // First 10 usernames
								});
							}
						}
					}

					// Count online members (requires GuildPresences intent)
					const onlineCount = guild.members.cache.filter(
						(m) => m.presence?.status && m.presence.status !== 'offline'
					).size;

					// Get user's roles in this guild (for context)
					const userRoles = member.roles.cache
						.filter((r) => r.id !== guild.id) // Exclude @everyone
						.sort((a, b) => b.position - a.position)
						.map((r) => r.name)
						.slice(0, 5); // Top 5 roles

					managedGuilds.push({
						id: guild.id,
						name: guild.name,
						isOwner,
						isAdmin: hasAdmin,
						// Detailed Discord permissions for this user
						permissions: {
							administrator: hasAdmin,
							manageGuild: hasManageGuild,
							manageChannels: hasManageChannels,
							manageRoles: hasManageRoles,
							manageMessages: hasManageMessages,
							manageWebhooks: hasManageWebhooks,
							manageEvents: hasManageEvents,
							kickMembers: hasKickMembers,
							banMembers: hasBanMembers,
						},
						userRoles,
						// Include live stats from Discord.js cache
						memberCount: guild.memberCount,
						onlineCount,
						channelCount: guild.channels.cache.size,
						roleCount: guild.roles.cache.size,
						emojiCount: guild.emojis.cache.size,
						boostCount: guild.premiumSubscriptionCount || 0,
						boostLevel: guild.premiumTier,
						// Voice channel stats
						voiceMemberCount,
						voiceChannels,
					});
				}
			}
		} catch {
			// Member not in this guild, skip
			log.debug(`[DM] Could not check membership for ${userId} in ${guild.name}`);
		}
	}

	return {
		isManager: managedGuilds.length > 0,
		managedGuilds,
	};
}

/**
 * Format a list of servers for display
 * @param {Object[]} guilds - Array of guild objects
 * @param {string|null} selectedGuildId - Currently selected guild ID
 * @returns {string}
 */
function formatServerList(guilds, selectedGuildId) {
	if (guilds.length === 0) {
		return "You don't manage any servers where I'm installed.";
	}

	let response = '**Your Servers:**\n\n';
	for (const guild of guilds) {
		const isSelected = guild.id === selectedGuildId;
		const marker = isSelected ? '✅ ' : '• ';
		const selectedText = isSelected ? ' *(currently selected)*' : '';
		// Escaped: a name like "*Space" inside ** ** turns into ***Space** and
		// Discord renders it as mangled emphasis instead of the actual name.
		response += `${marker}**${escapeDiscordMarkdown(guild.name)}**${selectedText}\n`;
		response += `   Members: ${guild.memberCount || '?'} | Channels: ${guild.channelCount || '?'}\n`;
	}

	response += '\n**To select a server:**\n';
	response += '• `switch to <server name>`\n';
	response += '• `select <server name>`\n';
	response += '• `use server <server name>`\n';

	if (selectedGuildId) {
		response += `\nCurrently working with: **${guilds.find((g) => g.id === selectedGuildId)?.name || 'Unknown'}**`;
	} else if (guilds.length === 1) {
		response += `\n💡 *Since you only manage one server, I'll automatically use **${guilds[0].name}**.*`;
	}

	return response;
}

/**
 * Ask the worker API whether the DM author has a registered local runner.
 * If so, the API will dispatch the message as a job and return dispatch info.
 *
 * @param {{ userId: string, userName?: string, content: string, history?: any[], managedGuilds?: any[], selectedGuild?: any, selectedGuildId?: string }} args
 * @returns {Promise<{ dispatched: boolean, jobId?: number, runner?: any, reason?: string } | null>}
 */
async function dispatchDMToLocalRunner({
	userId,
	userName,
	content,
	history,
	managedGuilds,
	selectedGuild,
	selectedGuildId,
}) {
	const url = `${API_BASE}/api/gateway/dm-runner`;
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				userId,
				userName,
				content,
				history,
				managedGuilds,
				selectedGuild,
				selectedGuildId: selectedGuildId || selectedGuild?.id || null,
			}),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			log.warn(`[DM] dm-runner endpoint returned ${response.status}: ${text.slice(0, 200)}`);
			return null;
		}
		return await response.json();
	} catch (err) {
		log.warn('[DM] dm-runner fetch failed:', err?.message || err);
		return null;
	}
}

/**
 * Enqueue an asynchronous AI autopilot job for DM handling.
 *
 * @param {{ userId: string, userName?: string, content: string, history?: any[], managedGuilds?: any[], selectedGuild?: any, isSuperAdmin?: boolean }} args
 * @returns {Promise<{ queued: boolean, jobId?: number, correlationId?: string, queueAccepted?: boolean, reason?: string } | null>}
 */
async function dispatchDMToAutopilot({
	userId,
	userName,
	content,
	history,
	managedGuilds,
	selectedGuild,
	isSuperAdmin,
}) {
	const url = `${API_BASE}/api/gateway/dm-autopilot`;
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				userId,
				userName,
				content,
				history,
				managedGuilds,
				selectedGuild,
				isSuperAdmin,
			}),
		});

		if (!response.ok) {
			const text = await response.text().catch(() => '');
			log.warn(
				`[DM] dm-autopilot endpoint returned ${response.status}: ${text.slice(0, 200)}`
			);
			return null;
		}

		return await response.json();
	} catch (err) {
		log.warn('[DM] dm-autopilot fetch failed:', err?.message || err);
		return null;
	}
}

/**
 * Handle a direct message to the bot
 * @param {Message} message - The DM message
 * @param {Client} client - Discord client
 */
async function handleDirectMessage(message, client) {
	const userId = message.author.id;
	const userName = message.author.tag || message.author.username;
	const content = message.content;

	log.info(`[DM] Received DM from ${userName} (${userId}): ${content.substring(0, 100)}`);

	// Ignore bot messages and empty messages
	if (message.author.bot || !content.trim()) {
		return;
	}

	// Check if AI is enabled
	if (!isAIEnabled(process.env)) {
		log.debug('[DM] AI is not enabled, ignoring DM');
		return;
	}

	const workersAIModelConfig = await getWorkersAIModelConfig();

	// Start typing indicator while we check permissions and generate response
	await message.channel.sendTyping().catch(() => {});

	// Check if the user is a manager of any guild the bot is in
	const { isManager, managedGuilds } = await checkUserIsManager(client, userId);

	if (!isManager) {
		log.debug(`[DM] User ${userName} is not a manager of any bot guilds`);
		await message
			.reply({
				content:
					"👋 Hi! I only respond to DMs from server managers. If you manage a server where I'm installed, please make sure you have the **Manage Server** permission.",
			})
			.catch((err) => log.error('[DM] Failed to send non-manager reply:', err.message));
		return;
	}

	log.info(
		`[DM] User ${userName} manages ${managedGuilds.length} guild(s): ${managedGuilds.map((g) => g.name).join(', ')}`
	);

	// Get user's session
	const session = getUserSession(userId);

	// If user only has one server, auto-select it
	if (managedGuilds.length === 1 && !session.selectedGuildId) {
		setUserSelectedGuild(userId, managedGuilds[0].id, managedGuilds[0].name);
	}

	// Check if user is trying to select a server
	const serverSelection = parseServerSelection(content, managedGuilds);

	if (serverSelection.matched) {
		if (serverSelection.listServers) {
			// User wants to list their servers
			const response = formatServerList(managedGuilds, session.selectedGuildId);
			await message
				.reply({ content: response })
				.catch((err) => log.error('[DM] Failed to send server list:', err.message));
			return;
		}

		if (serverSelection.ambiguous) {
			// Several servers match. Ask rather than silently picking one.
			const options = serverSelection.candidates
				.map((g) => `• **${escapeDiscordMarkdown(g.name)}**`)
				.join('\n');
			const response =
				`"${escapeDiscordMarkdown(serverSelection.query)}" matches more than one ` +
				`server:\n\n${options}\n\nWhich did you mean? You can give the full name or the server ID.`;
			await message
				.reply({ content: response })
				.catch((err) =>
					log.error('[DM] Failed to send ambiguous server prompt:', err.message)
				);
			return;
		}

		if (serverSelection.notFound) {
			// Server selection attempted but no match
			const response =
				`❌ I couldn't find a server matching "${escapeDiscordMarkdown(
					serverSelection.query
				)}".\n\n` + formatServerList(managedGuilds, session.selectedGuildId);
			await message
				.reply({ content: response })
				.catch((err) => log.error('[DM] Failed to send server not found:', err.message));
			return;
		}

		if (serverSelection.guildId) {
			// Successfully matched a server
			setUserSelectedGuild(userId, serverSelection.guildId, serverSelection.guildName);
			const response = `✅ Switched to **${escapeDiscordMarkdown(serverSelection.guildName)}**. I'll now answer questions about this server.\n\nWhat would you like to know?`;
			await message
				.reply({ content: response })
				.catch((err) =>
					log.error('[DM] Failed to send server selection confirmation:', err.message)
				);
			return;
		}
	}

	// Get updated session after potential auto-selection
	const currentSession = getUserSession(userId);

	// Find the selected guild object from managed guilds
	const selectedGuild = currentSession.selectedGuildId
		? managedGuilds.find((g) => g.id === currentSession.selectedGuildId)
		: null;

	// Check if user is a superadmin
	const isSuperAdmin = checkIsSuperAdmin(userId);
	if (isSuperAdmin) {
		log.info(`[DM] User ${userName} is a superadmin`);
	}

	const autopilotEnabled =
		String(process.env.DM_AUTOPILOT_ENABLED || '')
			.trim()
			.toLowerCase() === 'true';

	// Add user message to conversation history
	addToConversationHistory(userId, 'user', content);
	const requestedScreenshot = SCREENSHOT_REQUEST_RE.test(content);

	// If the user has a registered local runner, dispatch the DM to it
	// instead of going through Workers AI.
	try {
		const dispatch = await dispatchDMToLocalRunner({
			userId,
			userName,
			content,
			history: currentSession.conversationHistory.slice(0, -1),
			managedGuilds,
			selectedGuild,
			selectedGuildId: currentSession.selectedGuildId,
		});
		if (dispatch?.dispatched) {
			log.info(
				`[DM] Dispatched to local runner: jobId=${dispatch.jobId || 'n/a'} jobType=${dispatch.jobType || 'unknown'} runner=${dispatch.runner?.display_name || dispatch.runner?.hostname || 'unknown'}`
			);
			const runnerName =
				dispatch.runner?.display_name || dispatch.runner?.hostname || 'your local runner';
			const onlineNote = dispatch.runner?.is_online
				? ''
				: ' (currently offline — it will pick this up when it reconnects)';
			const isScreenshotJob = dispatch.jobType === 'screenshot_capture';
			await message
				.reply({
					content: isScreenshotJob
						? `📸 I'm going to take a screenshot on **${runnerName}**${onlineNote}. I'll DM the image back when it finishes. (job #${dispatch.jobId})`
						: `📨 Sent to **${runnerName}**${onlineNote}. (job #${dispatch.jobId})`,
				})
				.catch((err) =>
					log.error('[DM] Failed to send runner-dispatch reply:', err.message)
				);
			return;
		}

		log.info(
			`[DM] Local runner not dispatched: reason=${dispatch?.reason || 'no_response'} requestedScreenshot=${requestedScreenshot ? 'yes' : 'no'}`
		);

		if (requestedScreenshot) {
			const reason = dispatch?.reason;
			const detail =
				typeof dispatch?.error === 'string' && dispatch.error.trim()
					? `\n\nDetails: ${dispatch.error.trim().slice(0, 500)}`
					: '';
			let failureMessage;
			if (reason === 'no_runner') {
				failureMessage =
					"I couldn't find any registered local runner systems for your account, so I can't take that screenshot yet.";
			} else if (reason === 'no_guild_context') {
				failureMessage =
					'Pick a server first (for example: `switch to <server name>`), then try the screenshot again.';
			} else if (reason === 'guild_not_enabled') {
				failureMessage =
					'Local runner assist is disabled for this server. The server owner can enable it in Server Settings.';
			} else if (reason === 'user_not_allowed') {
				failureMessage =
					"You're not on this server's local runner allow list. Ask the server owner to grant access.";
			} else if (reason === 'preference_disabled') {
				failureMessage =
					'Your account is set to use cloud AI first for DMs. Enable the Local Runners preference to route screenshot requests through your local runner.';
			} else if (reason === 'no_active_runner') {
				failureMessage =
					'I can see your local runner systems, but none are active right now. Start one and try again.';
			} else if (reason === 'dispatch_failed') {
				failureMessage = `I couldn't queue that screenshot request on your local runner.${detail}`;
			} else {
				failureMessage =
					"I couldn't reach your local runner screenshot service right now. Please try again in a moment.";
			}

			await message
				.reply({ content: `❌ ${failureMessage}` })
				.catch((err) =>
					log.error('[DM] Failed to send screenshot dispatch failure reply:', err.message)
				);
			return;
		}
	} catch (err) {
		log.warn(
			'[DM] Local runner dispatch check failed, falling back to AI:',
			err?.message || err
		);

		if (requestedScreenshot) {
			await message
				.reply({
					content:
						"❌ I couldn't queue the screenshot request on your local runner because the dispatch service is unavailable right now. Please try again shortly.",
				})
				.catch((sendErr) =>
					log.error(
						'[DM] Failed to send screenshot dispatch exception reply:',
						sendErr.message
					)
				);
			return;
		}
	}

	if (autopilotEnabled) {
		try {
			const dispatch = await dispatchDMToAutopilot({
				userId,
				userName,
				content,
				history: currentSession.conversationHistory.slice(0, -1),
				managedGuilds,
				selectedGuild,
				isSuperAdmin,
			});

			if (dispatch?.queued) {
				log.info(
					`[DM] Enqueued autopilot job: jobId=${dispatch.jobId || 'n/a'} correlationId=${dispatch.correlationId || 'n/a'} queueAccepted=${dispatch.queueAccepted ? 'yes' : 'no'}`
				);

				await message
					.reply({
						content: `🛫 Autopilot accepted your request and will keep working until it completes.\nJob: **${dispatch.correlationId || `#${dispatch.jobId}`}**\nI'll DM you with progress and the final result.`,
					})
					.catch((err) =>
						log.error('[DM] Failed to send autopilot enqueue reply:', err.message)
					);
				return;
			}
		} catch (err) {
			log.warn(
				'[DM] Autopilot enqueue failed, falling back to direct AI:',
				err?.message || err
			);
		}
	}

	// Generate AI response with MCP tool access
	const env = {
		...process.env,
		...(workersAIModelConfig?.primaryModelId
			? { CLOUDFLARE_AI_MODEL: workersAIModelConfig.primaryModelId }
			: {}),
		...(workersAIModelConfig?.candidateModelIds
			? { CLOUDFLARE_AI_MODELS: workersAIModelConfig.candidateModelIds }
			: {}),
		...(workersAIModelConfig?.routingStrategy
			? { CLOUDFLARE_AI_MODEL_ROUTING: workersAIModelConfig.routingStrategy }
			: {}),
	};

	const aiResult = await generateChatResponse(
		{
			message: content,
			userName,
			userId,
			isSuperAdmin, // Pass superadmin status
			history: currentSession.conversationHistory.slice(0, -1), // Exclude the message we just added (it's passed separately)
			managedGuilds, // Pass all guilds so AI knows what's available
			selectedGuild, // Pass the currently selected guild
			selectedGuildId: currentSession.selectedGuildId,
			selectedGuildName: currentSession.selectedGuildName,
		},
		env
	);

	if (!aiResult.success) {
		log.error('[DM] AI response failed:', aiResult.error);
		await message
			.reply({
				content:
					'Sorry, I encountered an error while processing your message. Please try again later.',
			})
			.catch((err) => log.error('[DM] Failed to send error reply:', err.message));
		return;
	}

	// Store the AI response in conversation history
	addToConversationHistory(userId, 'assistant', aiResult.response);

	// Log if tools were used
	if (aiResult.toolsUsed && aiResult.toolsUsed.length > 0) {
		log.info(`[DM] AI used MCP tools: ${aiResult.toolsUsed.join(', ')}`);
	}

	// Send the AI response
	// Discord has a 2000 character limit, so we may need to split
	const response = aiResult.response;

	if (response.length <= 2000) {
		await message
			.reply({ content: response })
			.catch((err) => log.error('[DM] Failed to send AI reply:', err.message));
	} else {
		// Split into multiple messages
		const chunks = response.match(/[\s\S]{1,1990}/g) || [];
		for (const chunk of chunks) {
			await message.channel
				.send({ content: chunk })
				.catch((err) => log.error('[DM] Failed to send AI reply chunk:', err.message));
		}
	}
}

/**
 * Log event via API and process automations
 * @param {Object} event - The event data to log
 */
async function logEventViaAPI(event) {
	const url = `${API_BASE}/api/logs/create`;
	log.debug(`[DEBUG] Posting to ${url}`);
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify(event),
		});

		log.debug(`[DEBUG] Response status: ${response.status}`);
		if (!response.ok) {
			const errorBody = await response.text();
			log.error(`Failed to log event via API: ${response.status} - ${errorBody}`);
		} else {
			log.debug(`[DEBUG] Event logged successfully`);
		}
	} catch (error) {
		log.error('Error logging event:', error.message);
	}

	// Process automations for this event
	await processEventAutomations(event);
}

/**
 * What a member is doing, as opposed to what their microphone is doing.
 *
 * Discord surfaces embedded Activities — Watch Together, Poker Night and the
 * rest — through presence rather than through voice state, so none of it was
 * visible on a page built entirely from `voiceStates`. A channel could have
 * four people watching a video together and the page would show four sets of
 * mute badges and nothing else.
 *
 * Custom status (type 4) is dropped: it is a user's status text, not something
 * happening in the channel. Everything else is passed through with its type, so
 * the UI can distinguish "Playing" from "Listening" rather than guessing.
 *
 * A caveat worth keeping in mind when reading the result: presence does not
 * cleanly separate an embedded Activity from an ordinary game. Both arrive as
 * type 0 with an `applicationId`. We report what Discord told us and let the
 * reader judge, rather than inventing a distinction the API does not make.
 */
function getMemberActivities(member) {
	try {
		const activities = member?.presence?.activities;
		if (!Array.isArray(activities) || activities.length === 0) return [];

		return activities
			.filter((activity) => activity && activity.type !== 4)
			.map((activity) => ({
				name: activity.name || null,
				type: typeof activity.type === 'number' ? activity.type : null,
				details: activity.details || null,
				state: activity.state || null,
				application_id: activity.applicationId || null,
				started_at: activity.createdTimestamp
					? new Date(activity.createdTimestamp).toISOString()
					: null,
			}))
			.filter((activity) => activity.name);
	} catch {
		// Presence is optional and best-effort — never break the snapshot for it.
		return [];
	}
}

function getActiveVoiceSessionsForGuild(guild) {
	const activeSessions = [];
	const seenUserIds = new Set();

	for (const voiceState of guild.voiceStates.cache.values()) {
		if (!voiceState.channelId) {
			continue;
		}

		const userId = voiceState.id || voiceState.member?.id;
		if (!userId || seenUserIds.has(userId)) {
			continue;
		}

		seenUserIds.add(userId);
		const member = voiceState.member;
		const user = member?.user;
		activeSessions.push({
			user_id: userId,
			channel_id: voiceState.channelId,
			channel_name: voiceState.channel?.name || null,
			user_name: user?.username || user?.tag || null,
			display_name: member?.displayName || user?.globalName || user?.username || null,
			avatar_url:
				member?.displayAvatarURL?.({ size: 64 }) ||
				user?.displayAvatarURL?.({ size: 64 }) ||
				null,
			self_mute: Boolean(voiceState.selfMute),
			self_deaf: Boolean(voiceState.selfDeaf),
			server_mute: Boolean(voiceState.serverMute),
			server_deaf: Boolean(voiceState.serverDeaf),
			streaming: Boolean(voiceState.streaming),
			self_video: Boolean(voiceState.selfVideo),
			suppress: Boolean(voiceState.suppress),
			is_bot: Boolean(user?.bot),
			activities: getMemberActivities(member),
		});
	}

	return activeSessions;
}

function buildGuildLiveVoiceSnapshot(guild) {
	return buildLiveVoiceSnapshot(getActiveVoiceSessionsForGuild(guild), new Date().toISOString());
}

function broadcastGuildLiveVoiceSnapshot(guild, reason) {
	if (!guild) {
		return;
	}

	broadcastLiveUpdate(guild.id, 'voice_snapshot', {
		type: 'voice_snapshot',
		guildId: guild.id,
		reason,
		data: buildGuildLiveVoiceSnapshot(guild),
	});
}

// Guilds whose last successfully-posted snapshot had nobody in voice. The
// server side of a snapshot is a read of every open voice_sessions row plus a
// live_voice_states rewrite, so posting "still empty" once a minute for every
// quiet guild was one of the largest D1 rows-read sources on the account.
// Once a guild is known-empty on both sides there is nothing left to
// reconcile, so the minute poll can skip it until voice activity resumes.
const voiceSessionKnownEmptyGuilds = new Set();

async function postVoiceSessionSnapshot(guild, reason) {
	const activeSessions = getActiveVoiceSessionsForGuild(guild);

	const response = await fetch(`${API_BASE}/api/voice/reconcile`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
		},
		body: JSON.stringify({
			guild_id: guild.id,
			reason,
			active_sessions: activeSessions,
		}),
	});

	if (!response.ok) {
		// Leave the known-empty state alone on failure so the next poll retries.
		const errorText = await response.text();
		throw new Error(
			`Voice reconciliation failed for guild ${guild.id}: ${response.status} ${errorText}`
		);
	}

	if (activeSessions.length === 0) {
		voiceSessionKnownEmptyGuilds.add(guild.id);
	} else {
		voiceSessionKnownEmptyGuilds.delete(guild.id);
	}

	return response.json();
}

/**
 * Ask the app to create a room for a member who joined a join-to-create lobby.
 *
 * The gateway has no database, so the decision (is this channel a lobby? may
 * this member create? are they under the cap?) and the creation itself both
 * happen server-side; the gateway only moves the member into what comes back.
 */
async function createLobbyRoom(guild, member, lobbyChannelId) {
	const response = await fetch(`${API_BASE}/api/rooms/${guild.id}/lobby`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
		},
		body: JSON.stringify({
			lobby_channel_id: lobbyChannelId,
			user_id: member?.id || member?.user?.id,
			user_name: member?.user?.username || null,
			display_name: member?.displayName || member?.user?.username || null,
			role_ids: member?.roles?.cache?.map((role) => role.id) || [],
			bot_id: guild.client?.user?.id || null,
		}),
	});

	if (!response.ok) {
		throw new Error(`Lobby room create failed: ${response.status}`);
	}
	return response.json();
}

async function liftTimeboxOnJoin(guildId, userId, channelId, joined = true) {
	try {
		await fetch(`${API_BASE}/api/timebox/${guildId}/voice-join`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({ user_id: userId, channel_id: channelId, joined }),
		});
	} catch (error) {
		log.warn(`[Timebox] Could not lift a held mute on join: ${error.message}`);
	}
}

/**
 * Lobby channel ids per guild, as last reported by the app.
 *
 * This runs on every voice join in every guild, so the default has to be free:
 * once a guild is known to have no lobbies (the overwhelming majority), joins
 * there cost nothing until the entry ages out.
 */
const guildLobbyCache = new Map();
const LOBBY_CACHE_MS = 5 * 60_000;

function rememberLobbyChannels(guildId, channelIds) {
	if (!Array.isArray(channelIds)) return;
	guildLobbyCache.set(guildId, {
		ids: new Set(channelIds.map(String)),
		fetchedAt: Date.now(),
	});
}

/**
 * Handle a voice join that might be a join-to-create lobby.
 *
 * A member the bot moves into a fresh room arrives as a voice *move*, not a
 * join, so a created room can never bounce back through here as a lobby.
 */
async function handleLobbyJoin(guild, member, channelId) {
	const cached = guildLobbyCache.get(guild.id);
	if (
		cached &&
		Date.now() - cached.fetchedAt < LOBBY_CACHE_MS &&
		!cached.ids.has(String(channelId))
	) {
		return;
	}

	try {
		const result = await createLobbyRoom(guild, member, channelId);
		rememberLobbyChannels(guild.id, result?.lobby_channel_ids);
		if (!result?.created || !result.channel_id) return;

		// Moving them is the whole point of a lobby — if the move fails the room
		// still exists and they can walk into it themselves.
		try {
			await member.voice.setChannel(result.channel_id, 'Moved into their new room');
		} catch (error) {
			log.warn(`[Rooms] Could not move member into new room: ${error.message}`);
		}
	} catch (error) {
		log.warn(`[Rooms] Lobby handling failed for guild ${guild.id}: ${error.message}`);
	}
}

/**
 * Release Rooms: voice channels that need a signed release. The app holds the list and answers
 * every join check with it, so a guild with no gated rooms costs one call a minute, not one per
 * join. The channel's own permissions are the first gate; this is the second, for anyone who got
 * in anyway (a role granted by hand, a channel opened up again).
 */
const guildReleaseCache = new Map();
const RELEASE_CACHE_MS = 60_000;

async function handleReleaseJoin(guild, member, channelId) {
	const cached = guildReleaseCache.get(guild.id);
	if (
		cached &&
		Date.now() - cached.fetchedAt < RELEASE_CACHE_MS &&
		!cached.ids.has(String(channelId))
	) {
		return;
	}
	try {
		const response = await fetch(`${API_BASE}/api/releases/${guild.id}/join`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				user_id: member?.id || member?.user?.id,
				channel_id: String(channelId),
				role_ids: member?.roles?.cache?.map((role) => role.id) || [],
			}),
		});
		if (!response.ok) throw new Error(`status ${response.status}`);
		const result = await response.json();
		if (Array.isArray(result?.gated_channel_ids))
			guildReleaseCache.set(guild.id, {
				ids: new Set(result.gated_channel_ids.map(String)),
				fetchedAt: Date.now(),
			});
	} catch (error) {
		log.warn(`[Release] join check failed for guild ${guild.id}: ${error.message}`);
	}
}

/**
 * Voice chat cleanup: voice channels whose chat is cleared per member when they leave. The app
 * holds the list; the gateway caches it per guild like the lobby list, so a leave in a guild
 * with no cleanup channels costs nothing until the entry ages out.
 */
const guildCleanupCache = new Map();
const CLEANUP_CACHE_MS = 5 * 60_000;
/** If the app cannot be reached, do not ask again for this long (a leave storm must not hammer it). */
const CLEANUP_RETRY_MS = 30_000;

async function cleanupChannelIds(guildId) {
	const cached = guildCleanupCache.get(guildId);
	if (cached && Date.now() < cached.expiresAt) return cached.ids;
	try {
		const response = await fetch(`${API_BASE}/api/voice-chat/${guildId}/leave`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: '{}',
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error(`status ${response.status}`);
		const result = await response.json();
		const ids = new Set((result?.channel_ids || []).map(String));
		guildCleanupCache.set(guildId, { ids, expiresAt: Date.now() + CLEANUP_CACHE_MS });
		return ids;
	} catch (error) {
		// Keep the last known list through an outage; with none, assume nothing is ticked.
		const ids = cached?.ids || new Set();
		guildCleanupCache.set(guildId, { ids, expiresAt: Date.now() + CLEANUP_RETRY_MS });
		throw error;
	}
}

// A leaver's messages go a little after they leave, not at once: a dropped connection that
// rejoins in seconds keeps its messages. Someone who posts without being in the channel gets the
// same wait from their first message. Everyone due in that time is cleaned in one pass over the
// chat, and a channel never has two passes running at the same time.
const CLEANUP_GRACE_MS = 45_000;
const cleanupQueues = new Map(); // channelId -> { users:Map<userId, since>, timer, running }

/** Milliseconds until the first queued person is due, or null when nobody is queued. */
function nextCleanupDelay(q) {
	let soonest = Infinity;
	for (const since of q.users.values()) soonest = Math.min(soonest, since);
	return soonest === Infinity ? null : Math.max(1000, soonest + CLEANUP_GRACE_MS - Date.now());
}

/** `restart`: a leave starts the wait again; a message from someone outside keeps its first time. */
function queueVoiceChatCleanup(guild, userId, voiceChannel, restart = true) {
	let q = cleanupQueues.get(voiceChannel.id);
	if (!q) {
		q = { users: new Map(), timer: null, running: false };
		cleanupQueues.set(voiceChannel.id, q);
	}
	if (restart || !q.users.has(userId)) q.users.set(userId, Date.now());
	if (q.timer || q.running) return;
	q.timer = setTimeout(
		() => runVoiceChatCleanup(guild, voiceChannel, q),
		nextCleanupDelay(q) ?? CLEANUP_GRACE_MS
	);
}

async function runVoiceChatCleanup(guild, voiceChannel, q) {
	q.timer = null;
	q.running = true;
	// Only people whose wait is over; the rest stay queued for the next pass.
	const users: Set<string> = new Set();
	for (const [id, since] of q.users) {
		if (Date.now() - since >= CLEANUP_GRACE_MS - 1000) {
			users.add(id);
			q.users.delete(id);
		}
	}
	try {
		// Anyone back in the channel by now keeps their messages.
		for (const id of [...users]) {
			if (guild.voiceStates.cache.get(id)?.channelId === voiceChannel.id) users.delete(id);
		}
		if (!users.size) return;

		const messages = [];
		let before;
		while (messages.length < MAX_SCAN) {
			const page = await voiceChannel.messages.fetch({ limit: 100, before });
			for (const m of page.values()) {
				// A bot's message belongs to whoever ran the command or whose message it answers.
				const bot = Boolean(m.author?.bot) || Boolean(m.applicationId);
				messages.push({
					id: m.id,
					authorId: m.author?.id,
					createdAt: m.createdTimestamp,
					pinned: m.pinned,
					bot,
					triggeredBy: bot
						? m.interactionMetadata?.user?.id || m.interaction?.user?.id || null
						: null,
					replyTo: bot ? m.reference?.messageId || null : null,
				});
			}
			if (page.size < 100) break;
			before = page.lastKey();
		}
		// A reply to someone's message belongs to that someone, when that message is in view.
		const authorOf = new Map(messages.map((m) => [m.id, m.authorId]));
		for (const m of messages) {
			if (m.replyTo && !m.triggeredBy) m.triggeredBy = authorOf.get(m.replyTo) || null;
		}
		for (const userId of users) {
			// The read above takes seconds: someone who came back meanwhile keeps their messages.
			if (guild.voiceStates.cache.get(userId)?.channelId === voiceChannel.id) continue;
			const plan = planCleanup(messages, userId, Date.now());
			const chunks = bulkChunks(plan.bulk);
			// discord.js queues around Discord's rate limits; a failed batch must not stop the rest.
			for (const batch of chunks.bulk)
				await voiceChannel.bulkDelete(batch, true).catch(() => {});
			for (const id of [...chunks.single, ...plan.single]) {
				await voiceChannel.messages.delete(id).catch(() => {});
			}
		}
	} catch (error) {
		log.warn(`[VoiceChat] Cleanup failed in guild ${guild.id}: ${error.message}`);
	} finally {
		q.running = false;
		// People who left (or posted) during the pass get their own.
		const again = nextCleanupDelay(q);
		if (again !== null) {
			q.timer = setTimeout(() => runVoiceChatCleanup(guild, voiceChannel, q), again);
		} else {
			cleanupQueues.delete(voiceChannel.id);
		}
	}
}

/** A member left a voice channel: schedule their cleanup if the owner ticked the channel. */
async function handleVoiceChatCleanup(guild, userId, voiceChannel) {
	try {
		if (!userId || !voiceChannel) return;
		const ids = await cleanupChannelIds(guild.id);
		if (!ids.has(String(voiceChannel.id))) return;
		queueVoiceChatCleanup(guild, userId, voiceChannel);
	} catch (error) {
		log.warn(
			`[VoiceChat] Could not check cleanup channels for guild ${guild.id}: ${error.message}`
		);
	}
}

/**
 * Someone posted in a voice channel's chat: if cleanup is on there and they are not in the channel,
 * their messages go after the grace period (unless they join by then).
 */
async function handleOutsiderMessage(message) {
	try {
		const channel = message.channel;
		if (!channel?.isVoiceBased?.() || message.author?.bot || message.webhookId) return;
		if (message.guild.voiceStates.cache.get(message.author.id)?.channelId === channel.id)
			return;
		const ids = await cleanupChannelIds(message.guild.id);
		if (!ids.has(String(channel.id))) return;
		queueVoiceChatCleanup(message.guild, message.author.id, channel, false);
	} catch (error) {
		log.warn(
			`[VoiceChat] Outsider check failed in guild ${message.guild?.id}: ${error.message}`
		);
	}
}

/** Tell the app a channel is gone so a room's ownership row can be closed. */
async function reportChannelDeleted(guildId, channelId) {
	try {
		await fetch(`${API_BASE}/api/rooms/${guildId}/channel-deleted`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({ channel_id: channelId }),
		});
	} catch (error) {
		log.warn(`[Rooms] Could not report deleted channel ${channelId}: ${error.message}`);
	}
}

/**
 * Send the guild's PUBLIC channel directory to the app, which stores it.
 *
 * Public means the `@everyone` role can view the channel. That check happens
 * here, where the permission overwrites are, and not at the API: a staff
 * channel that is never sent cannot be leaked later by an endpoint that
 * forgets a filter. Rooms SpaceBot made for members are dropped on the other
 * side, where the `managed_channels` table is.
 *
 * A full list every time. Discord gives no reliable "channel became private"
 * event — a role edit can hide a dozen channels at once with no CHANNEL_UPDATE
 * for any of them — so the directory is replaced wholesale rather than patched,
 * and anything that stopped being public simply stops arriving.
 */
const channelSyncTimers = new Map();

/** Coalesce a burst of channel events into one directory sync per guild. */
function scheduleGuildChannelSync(guild, reason, delayMs = 3000) {
	if (!guild) return;
	clearTimeout(channelSyncTimers.get(guild.id));
	channelSyncTimers.set(
		guild.id,
		setTimeout(() => {
			channelSyncTimers.delete(guild.id);
			void syncGuildChannels(guild, reason);
		}, delayMs)
	);
}

async function syncGuildChannels(guild, reason) {
	if (!guild) return;

	try {
		const everyone = guild.roles?.everyone;
		if (!everyone) return;

		const channels = [];
		for (const channel of guild.channels.cache.values()) {
			if (!channel?.id || !channel?.name) continue;

			// permissionsFor returns null for a channel the client cannot resolve;
			// treat that as not public rather than assuming the permissive case.
			const permissions = channel.permissionsFor?.(everyone);
			if (!permissions?.has(PermissionFlagsBits.ViewChannel)) continue;

			const parent = channel.parent || null;
			channels.push({
				channel_id: channel.id,
				name: channel.name,
				type: channel.type,
				topic: typeof channel.topic === 'string' ? channel.topic : null,
				parent_id: parent?.id ?? null,
				parent_name: parent?.name ?? null,
				position: typeof channel.rawPosition === 'number' ? channel.rawPosition : 0,
			});
		}

		const response = await fetch(`${API_BASE}/api/channels/sync`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({ guild_id: guild.id, reason, channels }),
		});

		if (!response.ok) {
			throw new Error(`${response.status} ${await response.text()}`);
		}
	} catch (error) {
		// A failed directory sync leaves the last good one in place. It is a
		// read-only convenience for other surfaces, never something the bot needs.
		log.warn(`[Channels] Sync failed for guild ${guild.id} after ${reason}: ${error.message}`);
	}
}

async function syncGuildLiveVoiceSnapshot(guild, reason) {
	if (!guild) {
		return;
	}

	broadcastGuildLiveVoiceSnapshot(guild, reason);

	try {
		await postVoiceSessionSnapshot(guild, reason);
	} catch (error) {
		log.warn(
			`[VoiceSessions] Live snapshot sync failed for guild ${guild.id} after ${reason}:`,
			error.message
		);
	}
}

async function reconcileVoiceSessionsViaAPI(
	client,
	reason,
	options: { force?: boolean; skipKnownEmpty?: boolean } = {}
) {
	const { force = false, skipKnownEmpty = false } = options;
	const now = Date.now();
	if (voiceSessionReconcileInFlight) {
		return;
	}

	if (!force && now - lastVoiceSessionReconcileAt < VOICE_SESSION_RECONCILE_COOLDOWN_MS) {
		log.debug(`[VoiceSessions] Skipping reconciliation for ${reason}; cooldown active`);
		return;
	}

	voiceSessionReconcileInFlight = true;
	lastVoiceSessionReconcileAt = now;

	try {
		let guildsProcessed = 0;
		let guildsSkipped = 0;
		let closedSessions = 0;
		let createdSessions = 0;
		let duplicateSessionsClosed = 0;

		for (const guild of client.guilds.cache.values()) {
			// Nothing in voice now and nothing left open server-side: the POST
			// would read every open session row only to change nothing.
			if (
				skipKnownEmpty &&
				voiceSessionKnownEmptyGuilds.has(guild.id) &&
				getActiveVoiceSessionsForGuild(guild).length === 0
			) {
				guildsSkipped++;
				continue;
			}

			const result = await postVoiceSessionSnapshot(guild, reason);
			broadcastGuildLiveVoiceSnapshot(guild, reason);
			guildsProcessed++;
			closedSessions += result.closedSessions || 0;
			createdSessions += result.createdSessions || 0;
			duplicateSessionsClosed += result.duplicateSessionsClosed || 0;
		}

		if (closedSessions > 0 || createdSessions > 0 || duplicateSessionsClosed > 0) {
			log.info(
				`[VoiceSessions] Reconciled ${guildsProcessed} guilds after ${reason}: closed=${closedSessions}, created=${createdSessions}, duplicates_closed=${duplicateSessionsClosed}`
			);
		} else {
			log.debug(
				`[VoiceSessions] Reconciled ${guildsProcessed} guilds after ${reason} with no changes (${guildsSkipped} idle guilds skipped)`
			);
		}
	} catch (error) {
		log.warn(`[VoiceSessions] Reconciliation after ${reason} failed:`, error.message);
	} finally {
		voiceSessionReconcileInFlight = false;
	}
}

function stopVoiceSessionPolling() {
	if (voiceSessionPollTimer) {
		clearInterval(voiceSessionPollTimer);
		voiceSessionPollTimer = null;
	}
}

// --- Shiritori ------------------------------------------------------------------
// The game lives on the site (it is D1 and the REST client); the gateway only
// forwards the words. It asks the site which channels to listen to, and keeps the
// cost of asking close to nothing:
//
//  - idle (no lobby or round anywhere): one cheap read a minute. That is all it
//    takes to notice a server turning Shiritori on.
//  - a lobby or round is open: every 5 seconds, which is also the round clock. The
//    bot's own lobby card appearing wakes the poll at once, so a new round is seen
//    straight away rather than up to a minute late.
//  - only a Chain channel or a *running* round's channel is listened to, and only
//    for a message that could be a move (one word of letters). Chat costs nothing.

const SHIRITORI_IDLE_POLL_MS = 60_000;
const SHIRITORI_ACTIVE_POLL_MS = 5_000;
const SHIRITORI_TICK_SLACK_MS = 2_500;
let shiritoriPollTimer: ReturnType<typeof setTimeout> | null = null;
let shiritoriStopped = true;
let shiritoriChannels = new Set<string>();
let shiritoriTicking = false;

const botHeaders = () => ({
	'Content-Type': 'application/json',
	Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
});

/** Poll once. Returns how long to wait before the next one. */
async function pollShiritoriState(): Promise<number> {
	try {
		const res = await fetch(`${API_BASE}/api/shiritori/state`, {
			headers: botHeaders(),
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) return SHIRITORI_IDLE_POLL_MS;
		const state = await res.json();
		shiritoriChannels = new Set([
			...state.chains.map((c) => c.channelId),
			...state.rounds.filter((r) => r.status === 'running').map((r) => r.channelId),
		]);
		// A voice round is ticked every poll, so someone leaving the call is noticed; any
		// other round only when its turn is overdue.
		const overdue = state.rounds.some(
			(r) =>
				r.status === 'running' &&
				(r.voice ||
					(r.turnEndsAt &&
						Date.now() > Date.parse(r.turnEndsAt) + SHIRITORI_TICK_SLACK_MS))
		);
		if (overdue && !shiritoriTicking) {
			shiritoriTicking = true;
			try {
				await fetch(`${API_BASE}/api/shiritori/tick`, {
					method: 'POST',
					headers: botHeaders(),
					signal: AbortSignal.timeout(15_000),
				});
			} finally {
				shiritoriTicking = false;
			}
		}
		return state.rounds.length > 0 ? SHIRITORI_ACTIVE_POLL_MS : SHIRITORI_IDLE_POLL_MS;
	} catch (error) {
		log.debug(`[Shiritori] State poll failed: ${error.message}`);
		return SHIRITORI_IDLE_POLL_MS;
	}
}

function scheduleShiritoriPoll(delayMs: number) {
	if (shiritoriStopped) return;
	if (shiritoriPollTimer) clearTimeout(shiritoriPollTimer);
	shiritoriPollTimer = setTimeout(async () => {
		scheduleShiritoriPoll(await pollShiritoriState());
	}, delayMs);
}

function startShiritoriPolling() {
	if (!shiritoriStopped) return;
	shiritoriStopped = false;
	scheduleShiritoriPoll(0);
	log.info(
		`[Shiritori] State poll started (${SHIRITORI_IDLE_POLL_MS / 1000}s idle, ${SHIRITORI_ACTIVE_POLL_MS / 1000}s while a round is open)`
	);
}

/** Poll now: something just showed that a round is starting. */
function wakeShiritoriPolling() {
	if (!shiritoriStopped) scheduleShiritoriPoll(0);
}

function stopShiritoriPolling() {
	shiritoriStopped = true;
	if (shiritoriPollTimer) {
		clearTimeout(shiritoriPollTimer);
		shiritoriPollTimer = null;
	}
}

/** The bot's own lobby card: buttons whose ids start with `shiritori:`. */
function isShiritoriCard(message, botUserId: string) {
	if (message.author?.id !== botUserId) return false;
	return message.components?.some((row) =>
		row.components?.some((c) => String(c.customId ?? '').startsWith('shiritori:'))
	);
}

/**
 * One request at a time per channel, in the order the words were sent. Two words
 * posted a second apart would otherwise race on the site, and the second one could
 * be judged against the word before the first: a spurious break. A request that
 * hangs is cut off, so it cannot hold the channel's queue for good.
 */
const shiritoriQueues = new Map<string, Promise<void>>();

function forwardShiritoriMessage(message, text: { content: string; addressed: boolean }) {
	const channelId = message.channelId;
	const previous = shiritoriQueues.get(channelId) ?? Promise.resolve();
	const next = previous.then(() => postShiritoriMessage(message, text));
	shiritoriQueues.set(channelId, next);
	void next.then(() => {
		if (shiritoriQueues.get(channelId) === next) shiritoriQueues.delete(channelId);
	});
}

async function postShiritoriMessage(message, text: { content: string; addressed: boolean }) {
	try {
		const res = await fetch(`${API_BASE}/api/shiritori/${message.guild.id}/message`, {
			method: 'POST',
			headers: botHeaders(),
			signal: AbortSignal.timeout(15_000),
			body: JSON.stringify({
				channelId: message.channelId,
				messageId: message.id,
				userId: message.author.id,
				userName: message.member?.displayName || message.author.username,
				content: text.content,
				addressed: text.addressed,
				sentAt: message.createdAt.toISOString(),
			}),
		});
		if (!res.ok) log.error(`[Shiritori] Message API returned ${res.status}`);
	} catch (error) {
		log.error('[Shiritori] Could not forward a message:', error.message);
	}
}

async function postShiritoriReaction(message, userId: string, botId?: string) {
	try {
		// The reaction may be on a message that was not in cache: fetch it for its text and author.
		const full = message.partial ? await message.fetch().catch(() => null) : message;
		if (!full || !full.guildId || full.author?.bot) return;
		const text = stripBotMention(full.content ?? '', botId, [
			full.guild?.members?.me?.roles?.botRole?.id,
		]);
		const res = await fetch(`${API_BASE}/api/shiritori/${full.guildId}/reaction`, {
			method: 'POST',
			headers: botHeaders(),
			signal: AbortSignal.timeout(15_000),
			body: JSON.stringify({
				channelId: full.channelId,
				messageId: full.id,
				userId,
				authorId: full.author?.id,
				content: text.content,
				addressed: text.addressed,
			}),
		});
		if (!res.ok) log.error(`[Shiritori] Reaction API returned ${res.status}`);
	} catch (error) {
		log.error('[Shiritori] Could not forward a reaction:', error.message);
	}
}

function startVoiceSessionPolling(client) {
	if (voiceSessionPollTimer) {
		return;
	}

	voiceSessionPollTimer = setInterval(() => {
		void reconcileVoiceSessionsViaAPI(client, 'minute_poll', {
			force: true,
			skipKnownEmpty: true,
		});
	}, VOICE_SESSION_POLL_INTERVAL_MS);

	log.info(
		`[VoiceSessions] Minute reconciliation poll started (${VOICE_SESSION_POLL_INTERVAL_MS / 1000}s interval)`
	);
}

/**
 * Tell the automation engine a voice channel's head-count just changed.
 * Not logged: it exists so VOICE_CHANNEL_THRESHOLD can tell a crossing from a
 * level. `delta` is +1 when the actor entered the channel and -1 when they
 * left, which gives the count before the change without a second read.
 */
/** Who is in a voice channel right now, for the automation variables {channel.members} and {channel.count}. */
function voiceChannelRoster(guild, channel) {
	const names = [];
	for (const voiceState of guild.voiceStates.cache.values()) {
		if (voiceState.channelId !== channel?.id) continue;
		const member = voiceState.member;
		if (member?.user?.bot) continue;
		names.push(member?.displayName || member?.user?.username || 'Someone');
	}
	return { channel_members: names.slice(0, 50), channel_count: names.length };
}

async function emitVoiceOccupancy(guild, channel, delta, actorIsBot) {
	if (!channel) return;
	let totalCount = 0;
	let humanCount = 0;
	for (const voiceState of guild.voiceStates.cache.values()) {
		if (voiceState.channelId !== channel.id) continue;
		totalCount++;
		if (!voiceState.member?.user?.bot) humanCount++;
	}

	await processEventAutomations({
		guild_id: guild.id,
		event_type: 'VOICE_CHANNEL_THRESHOLD',
		event_category: 'voice',
		channel_id: channel.id,
		channel_name: channel.name,
		details: {
			totalCount,
			humanCount,
			previousTotalCount: totalCount - delta,
			previousHumanCount: humanCount - (actorIsBot ? 0 : delta),
		},
	});
}

/**
 * Process automations for an event via API
 * The API handles database access and returns actions to execute
 * @param {Object} event - The event data
 */
async function processEventAutomations(event) {
	if (!discordClient) return;

	try {
		const url = `${API_BASE}/api/automations/${event.guild_id}/process`;
		log.debug(`[Automation] Calling ${url} for event ${event.event_type}`);

		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify({ event }),
		});

		log.debug(`[Automation] API response status: ${response.status}`);

		if (!response.ok) {
			if (response.status !== 404) {
				const errorText = await response.text();
				log.error(`[Automation] API error: ${response.status} - ${errorText}`);
			}
			return;
		}

		const data = await response.json();
		const { automations } = data;

		log.debug(`[Automation] Received ${automations?.length || 0} automations`);

		if (!automations || automations.length === 0) {
			return;
		}

		log.debug(
			`[Automation] Processing ${automations.length} automations for ${event.event_type}`
		);

		for (const automation of automations) {
			// Debug: log what we received
			log.debug(`[Automation] ${automation.name} action_type: ${automation.action_type}`);
			log.debug(
				`[Automation] ${automation.name} has actions: ${!!automation.action_config?.actions}`
			);
			if (automation.action_config?.actions) {
				log.debug(
					`[Automation] ${automation.name} actions count: ${automation.action_config.actions.length}`
				);
				for (const action of automation.action_config.actions) {
					log.debug(
						`[Automation] - Action: ${action.type}, content: ${action.config?.content}`
					);
				}
			}

			// Build list of actions to execute
			const actionsToExecute = [];
			if (
				automation.action_config?.actions &&
				Array.isArray(automation.action_config.actions)
			) {
				for (const action of automation.action_config.actions) {
					actionsToExecute.push({
						actionType: action.type,
						actionConfig: action.config || {},
						actionAutomation: {
							...automation,
							action_type: action.type,
							action_config: action.config || {},
							processed_content: action.config?.content,
							processed_reason: action.config?.reason,
							processed_thread_name: action.config?.thread_name,
						},
					});
				}
			} else {
				actionsToExecute.push({
					actionType: automation.action_type,
					actionConfig: automation.action_config || {},
					actionAutomation: automation,
				});
			}

			// Execute all actions and track per-action results
			const actionResults = [];
			let allSuccess = true;
			let firstError = null;

			for (let i = 0; i < actionsToExecute.length; i++) {
				const { actionType, actionConfig, actionAutomation } = actionsToExecute[i];
				const actionResult: {
					actionIndex: number;
					actionType: any;
					actionConfig: any;
					success?: boolean;
					result?: any;
					error?: any;
				} = {
					actionIndex: i,
					actionType,
					actionConfig,
				};

				try {
					const result = await executeAutomationAction(actionAutomation, event);
					actionResult.success = true;
					if (result !== undefined) actionResult.result = result;
				} catch (error) {
					actionResult.success = false;
					actionResult.error = error.message;
					allSuccess = false;
					if (!firstError) firstError = error.message;
					log.error(
						`[Automation] ${automation.name} - action ${i + 1}/${actionsToExecute.length} (${actionType}) failed: ${error.message}`
					);
					// Continue executing remaining actions even if one fails
				}

				actionResults.push(actionResult);
			}

			// Report results back to API with per-action details
			try {
				await fetch(`${API_BASE}/api/automations/${event.guild_id}/log`, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
					},
					body: JSON.stringify({
						automation_id: automation.id,
						trigger_event: event.event_type,
						trigger_data: event,
						success: allSuccess,
						error_message: firstError,
						action_result: actionResults,
					}),
				});
			} catch (logError) {
				log.error(`[Automation] Failed to log execution:`, logError.message);
			}

			if (allSuccess) {
				log.info(
					`[Automation] ${automation.name} - all ${actionsToExecute.length} action(s) executed successfully`
				);
			} else {
				log.error(`[Automation] ${automation.name} - completed with errors`);
			}
		}
	} catch (error) {
		log.error('[Automation] Processing error:', error.message);
	}
}

/**
 * Execute an automation action using the Discord client
 * @param {Object} automation - The automation configuration
 * @param {Object} event - The triggering event
 */
async function executeAutomationAction(automation, event) {
	const { action_type, action_config } = automation;
	const client = discordClient;

	if (!client) {
		throw new Error('Discord client not available');
	}

	// Helper to schedule a message via API instead of sending immediately
	async function scheduleMessageViaAPI(params) {
		const url = `${API_BASE}/api/scheduled-messages`;
		const response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
			},
			body: JSON.stringify(params),
		});
		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Failed to schedule message: ${errorText}`);
		}
		return await response.json();
	}

	switch (action_type) {
		case 'DELETE_USER_MESSAGES': {
			const channelIds = action_config.channel_ids || 'ALL';
			const maxAgeDays = resolveNumberValue(action_config.max_age_days, event, null);
			const maxMessages = resolveNumberValue(action_config.max_messages, event, null);
			const skipPinned =
				action_config.skip_pinned !== false && action_config.skip_pinned !== 'false';
			const userId = resolveTargetUser(action_config, event);

			if (!userId) {
				throw new Error('Missing user ID');
			}

			// Shared, paginated implementation (same as the edge engine), bounded by
			// the superadmin lookback ceiling fetched over HTTP.
			const { totalDeleted, channelsProcessed } = await deleteUserMessages(client, {
				guildId: event.guild_id,
				channelIds,
				userId,
				maxMessages,
				maxAgeDays,
				skipPinned,
				maxScan: await getMessagePurgeMaxScan(),
				onChannelDeleted: (channel, deleted) =>
					log.info(`[Automation] Deleted ${deleted} messages in #${channel.name}`),
			});

			log.info(`[Automation] Total deleted: ${totalDeleted} messages`);
			return { totalDeleted, channelsProcessed };
		}

		case 'DELETE_MESSAGES': {
			const channelIds = action_config.channel_ids;
			const limit = action_config.limit || 100;
			const userId = resolveTargetUser(action_config, event);

			if (!userId) {
				throw new Error('Missing user ID');
			}

			const { totalDeleted, channelsProcessed } = await deleteMessagesByUser(client, {
				guildId: event.guild_id,
				channelIds,
				userId,
				limit,
				maxScan: await getMessagePurgeMaxScan(),
				onChannelDeleted: (channel, deleted) =>
					log.info(`[Automation] Deleted ${deleted} messages in #${channel.name}`),
			});

			log.info(`[Automation] Total deleted: ${totalDeleted} messages`);
			return { totalDeleted, channelsProcessed };
		}

		case 'DELETE_MENTIONED_MESSAGES': {
			const channelIds = action_config.channel_ids;
			const limit = action_config.limit || 100;
			const userId = resolveTargetUser(action_config, event);

			if (!userId) {
				throw new Error('Missing user ID');
			}

			if (!channelIds) {
				throw new Error('No channels specified');
			}

			const { totalDeleted, channelsProcessed } = await deleteMentionedMessages(client, {
				guildId: event.guild_id,
				channelIds,
				userId,
				limit,
				maxScan: await getMessagePurgeMaxScan(),
				onChannelDeleted: (channel, deleted) =>
					log.info(
						`[Automation] Deleted ${deleted} messages mentioning <@${userId}> in #${channel.name}`
					),
			});

			log.info(`[Automation] Total deleted: ${totalDeleted} messages mentioning user`);
			return { totalDeleted, channelsProcessed };
		}

		case 'SEND_MESSAGE': {
			const content = automation.processed_content || action_config.content;

			// Ephemeral: send as interaction followup visible only to the user
			if (action_config.ephemeral && event.application_id && event.interaction_token) {
				if (!content) throw new Error('Missing message content');
				const payload: any = { flags: 64 };
				if (action_config.embed) {
					const embed: any = {
						description: content,
						color: 0x5865f2,
						timestamp: new Date().toISOString(),
					};
					if (action_config.embed_thumbnail_url)
						embed.thumbnail = { url: action_config.embed_thumbnail_url };
					if (action_config.embed_image_url)
						embed.image = { url: action_config.embed_image_url };
					payload.embeds = [embed];
				} else {
					payload.content = content;
				}
				const res = await fetch(
					`https://discord.com/api/v10/webhooks/${event.application_id}/${event.interaction_token}`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(payload),
					}
				);
				if (!res.ok) {
					const errText = await res.text();
					throw new Error(`Failed to send ephemeral followup: ${res.status} ${errText}`);
				}
				return { sent: true, ephemeral: true };
			}

			// "trigger" sends back to whatever channel fired the event/command.
			const channelSource = action_config.channel_source || 'configured';
			const channelId =
				channelSource === 'trigger' ? event.channel_id : action_config.channel_id;

			log.debug(`[SEND_MESSAGE] channelId: ${channelId}, content: ${content}`);
			log.debug(`[SEND_MESSAGE] action_config:`, JSON.stringify(action_config));

			if (!channelId || !content) {
				if (channelSource === 'trigger' && !channelId)
					throw new Error('No trigger channel available for this event');
				throw new Error(
					`Missing channel or content - channelId: ${channelId}, content: ${content}`
				);
			}

			// Schedule for later if configured
			if (action_config.send_later && action_config.send_later_delay) {
				const result = await scheduleMessageViaAPI({
					guild_id: event.guild_id,
					channel_id: channelId,
					action_type: 'SEND_MESSAGE',
					message_payload: {
						content,
						embed: !!action_config.embed,
						embed_color: action_config.embed ? 0x5865f2 : null,
						...(action_config.embed_thumbnail_url
							? { embed_thumbnail_url: action_config.embed_thumbnail_url }
							: {}),
						...(action_config.embed_image_url
							? { embed_image_url: action_config.embed_image_url }
							: {}),
					},
					delay: action_config.send_later_delay,
					created_by: event.actor_id,
					source_automation_id: automation.id,
				});
				return { scheduled: true, send_at: result.send_at };
			}

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			if (action_config.embed) {
				const msg = await channel.send({
					...sendNonce(),
					embeds: [
						{
							description: content,
							color: 0x5865f2,
							timestamp: new Date().toISOString(),
							...(action_config.embed_thumbnail_url
								? { thumbnail: { url: action_config.embed_thumbnail_url } }
								: {}),
							...(action_config.embed_image_url
								? { image: { url: action_config.embed_image_url } }
								: {}),
						},
					],
				});
				return { messageId: msg.id, channelId, embed: true };
			} else {
				const msg = await channel.send({ content, ...sendNonce() });
				return { messageId: msg.id, channelId };
			}
		}

		case 'SEND_MESSAGE_WITH_BUTTONS': {
			const content = automation.processed_content || action_config.content;

			// Build button components
			const { buildButtonComponents } = await import('../automation/engine.js');
			const buttonComponents = buildButtonComponents(
				action_config.buttons || [],
				event.guild_id,
				automation.id
			);

			// Ephemeral: send as interaction followup visible only to the user
			if (action_config.ephemeral && event.application_id && event.interaction_token) {
				if (!content) throw new Error('Missing message content');
				const payload: any = { flags: 64, components: buttonComponents };
				if (action_config.embed) {
					const embed: any = {
						description: content,
						color: 0x5865f2,
						timestamp: new Date().toISOString(),
					};
					if (action_config.embed_thumbnail_url)
						embed.thumbnail = { url: action_config.embed_thumbnail_url };
					if (action_config.embed_image_url)
						embed.image = { url: action_config.embed_image_url };
					payload.embeds = [embed];
				} else {
					payload.content = content;
				}
				const res = await fetch(
					`https://discord.com/api/v10/webhooks/${event.application_id}/${event.interaction_token}`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(payload),
					}
				);
				if (!res.ok) {
					const errText = await res.text();
					throw new Error(`Failed to send ephemeral followup: ${res.status} ${errText}`);
				}
				return { sent: true, ephemeral: true, buttonsAttached: buttonComponents.length };
			}

			const channelId = action_config.channel_id;

			if (!channelId || !content) throw new Error('Missing channel or content');

			// Schedule for later if configured
			if (action_config.send_later && action_config.send_later_delay) {
				const messagePayload = {
					content,
					embed: !!action_config.embed,
					embed_color: action_config.embed ? 0x5865f2 : null,
					...(action_config.embed_thumbnail_url
						? { embed_thumbnail_url: action_config.embed_thumbnail_url }
						: {}),
					...(action_config.embed_image_url
						? { embed_image_url: action_config.embed_image_url }
						: {}),
					components: buttonComponents,
				};
				const result = await scheduleMessageViaAPI({
					guild_id: event.guild_id,
					channel_id: channelId,
					action_type: 'SEND_MESSAGE_WITH_BUTTONS',
					message_payload: messagePayload,
					delay: action_config.send_later_delay,
					created_by: event.actor_id,
					source_automation_id: automation.id,
				});
				return {
					scheduled: true,
					send_at: result.send_at,
					buttonsAttached: buttonComponents.length,
				};
			}

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			const messagePayload: any = { components: buttonComponents };

			if (action_config.embed) {
				messagePayload.embeds = [
					{
						description: content,
						color: 0x5865f2,
						timestamp: new Date().toISOString(),
						...(action_config.embed_thumbnail_url
							? { thumbnail: { url: action_config.embed_thumbnail_url } }
							: {}),
						...(action_config.embed_image_url
							? { image: { url: action_config.embed_image_url } }
							: {}),
					},
				];
			} else {
				messagePayload.content = content;
			}

			const msg = await channel.send({ ...messagePayload, ...sendNonce() });
			return { messageId: msg.id, channelId, buttonsAttached: buttonComponents.length };
		}

		case 'SEND_STATS_WIDGET_IMAGE': {
			const channelSource = action_config.channel_source || 'configured';
			const channelId =
				channelSource === 'trigger' ? event.channel_id : action_config.channel_id;
			const widgetType = action_config.widget_type || 'voice_time';
			const period = action_config.period || '30d';
			const content = automation.processed_content || action_config.content || '';

			if (!channelId) {
				throw new Error(
					channelSource === 'trigger'
						? 'No trigger channel available for this event'
						: 'Missing channel'
				);
			}

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			const signingSecret = process.env.DISCORD_PUBLIC_KEY;
			const origin = resolveWidgetOrigin();
			const { pngData, filename, widgetInfo, periodLabel } = await fetchSignedWidgetPng({
				guildId: event.guild_id,
				type: widgetType,
				period,
				secret: signingSecret,
				origin,
			});

			const payload: any = {
				files: [{ attachment: pngData, name: filename }],
			};
			if (content) payload.content = content;

			const msg = await channel.send(payload);
			return {
				messageId: msg?.id,
				channelId,
				widgetType,
				widgetName: widgetInfo.name,
				period,
				periodLabel,
			};
		}

		case 'SEND_DM': {
			const userId = resolveTargetUser(action_config, event);
			const content = automation.processed_content || action_config.content;

			if (!userId) throw new Error('Missing target user');
			if (!content) throw new Error('Missing message content');

			// Schedule for later if configured
			if (action_config.send_later && action_config.send_later_delay) {
				const result = await scheduleMessageViaAPI({
					guild_id: event.guild_id,
					target_user_id: userId,
					action_type: 'SEND_DM',
					message_payload: {
						content,
						embed: !!action_config.embed,
						embed_color: action_config.embed ? 0x5865f2 : null,
						...(action_config.embed_thumbnail_url
							? { embed_thumbnail_url: action_config.embed_thumbnail_url }
							: {}),
						...(action_config.embed_image_url
							? { embed_image_url: action_config.embed_image_url }
							: {}),
					},
					delay: action_config.send_later_delay,
					created_by: event.actor_id,
					source_automation_id: automation.id,
				});
				return { scheduled: true, send_at: result.send_at, userId };
			}

			const user = await client.users.fetch(userId);
			if (!user) throw new Error('User not found');

			if (action_config.embed) {
				await user.send({
					embeds: [
						{
							description: content,
							color: 0x5865f2,
							timestamp: new Date().toISOString(),
							...(action_config.embed_thumbnail_url
								? { thumbnail: { url: action_config.embed_thumbnail_url } }
								: {}),
							...(action_config.embed_image_url
								? { image: { url: action_config.embed_image_url } }
								: {}),
						},
					],
				});
				return { dmSent: true, userId, embed: true };
			} else {
				await user.send(content);
				return { dmSent: true, userId };
			}
		}

		case 'ADD_ROLE': {
			// Support both legacy role_id (single) and new role_ids (comma-separated)
			const roleIds = action_config.role_ids
				? action_config.role_ids
						.split(',')
						.map((id) => id.trim())
						.filter(Boolean)
				: action_config.role_id
					? [action_config.role_id]
					: [];
			const userId = resolveTargetUser(action_config, event);

			if (roleIds.length === 0 || !userId)
				throw new Error(
					`Missing role or user ID (role_ids: ${roleIds.join(',') || 'none'}, actor_id: ${event.actor_id || 'none'}, target_id: ${event.target_id || 'none'})`
				);

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			for (const roleId of roleIds) {
				await member.roles.add(roleId);
			}
			return { userId, rolesAdded: roleIds };
		}

		case 'REMOVE_ROLE': {
			// Support both legacy role_id (single) and new role_ids (comma-separated)
			const roleIds = action_config.role_ids
				? action_config.role_ids
						.split(',')
						.map((id) => id.trim())
						.filter(Boolean)
				: action_config.role_id
					? [action_config.role_id]
					: [];
			const userId = resolveTargetUser(action_config, event);

			if (roleIds.length === 0 || !userId)
				throw new Error(
					`Missing role or user ID (role_ids: ${roleIds.join(',') || 'none'}, actor_id: ${event.actor_id || 'none'}, target_id: ${event.target_id || 'none'})`
				);

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			for (const roleId of roleIds) {
				await member.roles.remove(roleId);
			}
			return { userId, rolesRemoved: roleIds };
		}

		case 'KICK_MEMBER': {
			const userId = event.actor_id || event.target_id;
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			await member.kick(reason);
			return { userId, reason };
		}

		case 'BAN_MEMBER': {
			const userId = event.actor_id || event.target_id;
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';
			const deleteDays = action_config.delete_days || 0;

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			await guild.members.ban(userId, {
				reason,
				deleteMessageSeconds: deleteDays * 24 * 60 * 60,
			});
			return { userId, reason, deleteDays };
		}

		case 'TIMEOUT_MEMBER': {
			const userId = event.actor_id || event.target_id;
			const durationMinutes = resolveNumberValue(action_config.duration_minutes, event, 60);
			const duration = durationMinutes * 60 * 1000;
			const reason =
				automation.processed_reason || action_config.reason || 'Automated timeout';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			await member.timeout(duration, reason);
			return { userId, durationMinutes, reason };
		}

		case 'LOG_TO_CHANNEL': {
			const channelId = action_config.channel_id;
			const customContent = automation.processed_content;

			if (!channelId) throw new Error('Missing channel ID');

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			const embed = {
				title: `🤖 Automation: ${automation.name}`,
				description: customContent || `Triggered by **${event.event_type}**`,
				color: 0x5865f2,
				fields: [],
				timestamp: new Date().toISOString(),
				footer: { text: `Automation ID: ${automation.id}` },
			};

			if (event.actor_id) {
				embed.fields.push({
					name: 'Actor',
					value: `<@${event.actor_id}> (${event.actor_name || 'Unknown'})`,
					inline: true,
				});
			}

			if (event.target_id) {
				embed.fields.push({
					name: 'Target',
					value: `<@${event.target_id}> (${event.target_name || 'Unknown'})`,
					inline: true,
				});
			}

			if (event.channel_id) {
				embed.fields.push({
					name: 'Channel',
					value: channelLogLine(event, event.details)
						.replace(/^\*\*Channel:\*\* /, '')
						.trim(),
					inline: true,
				});
			}

			if (action_config.include_details && event.details) {
				const detailsStr = Object.entries(event.details)
					.filter(([_, v]) => v !== null && v !== undefined)
					.map(([k, v]) => `**${k}:** ${typeof v === 'object' ? JSON.stringify(v) : v}`)
					.join('\n');

				if (detailsStr) {
					embed.fields.push({
						name: 'Details',
						value: detailsStr.substring(0, 1024),
					});
				}
			}

			const logMsg = await channel.send({ embeds: [embed] });
			return { messageId: logMsg.id, channelId };
		}

		case 'CREATE_THREAD': {
			const channelId = action_config.channel_id;
			const threadName = automation.processed_thread_name || action_config.thread_name;
			const autoArchive = action_config.auto_archive_duration || 1440;

			if (!channelId || !threadName) {
				throw new Error('Missing channel or thread name');
			}

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			const thread = await channel.threads.create({
				name: threadName.substring(0, 100),
				autoArchiveDuration: autoArchive,
			});
			return { threadId: thread.id, threadName: threadName.substring(0, 100) };
		}

		case 'RENAME_CHANNEL': {
			// The rename needs the database (original name, rate limit), which the gateway lacks:
			// the app does it. It renders the name from the event, so variables work here too.
			const response = await fetch(`${API_BASE}/api/automations/${event.guild_id}/rename`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
				},
				body: JSON.stringify({ event, action_config }),
				signal: AbortSignal.timeout(15_000),
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok || result?.success === false) {
				throw new Error(result?.message || `Rename failed (${response.status})`);
			}
			return { outcome: result.outcome, message: result.message };
		}

		case 'SET_CHANNEL_TOPIC': {
			const channelId = action_config.channel_id || event.channel_id;
			if (!channelId) throw new Error('No channel to set the topic on');
			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');
			// A stored channel id must belong to the guild that owns the automation.
			if (String(channel.guildId ?? channel.guild_id) !== String(event.guild_id)) {
				throw new Error('Channel not found');
			}
			const topic = String(action_config.topic ?? '')
				.trim()
				.substring(0, 1024);
			await channel.edit({ topic }, 'Topic set by an automation');
			return { channelId, topic };
		}

		case 'ADD_REACTION': {
			const emoji = action_config.emoji;
			// For SLASH_COMMAND_USE events, messageId is the bot's response message
			const messageId = event.details?.messageId;
			const channelId = event.channel_id;

			if (!emoji) {
				throw new Error('Missing emoji');
			}

			if (!messageId) {
				throw new Error('No message ID available - this action requires a message event');
			}

			if (!channelId) {
				throw new Error('No channel ID available');
			}

			const channel = await client.channels.fetch(channelId);
			if (!channel) throw new Error('Channel not found');

			const message = await channel.messages.fetch(messageId);
			if (!message) throw new Error('Message not found');

			// Handle custom emoji format (e.g., <:name:id> or just the emoji)
			await message.react(emoji.trim());
			log.info(`[Automation] Added reaction ${emoji} to message ${messageId}`);
			return { emoji, messageId, channelId };
		}

		case 'SERVER_MUTE': {
			const userId = resolveTargetUser(action_config, event);
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			if (!member.voice.channelId) {
				throw new Error('Member is not in a voice channel');
			}

			await member.voice.setMute(true, reason);
			return { userId, reason };
		}

		case 'SERVER_UNMUTE': {
			const userId = resolveTargetUser(action_config, event);
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			if (!member.voice.channelId) {
				throw new Error('Member is not in a voice channel');
			}

			await member.voice.setMute(false, reason);
			return { userId, reason };
		}

		case 'SERVER_DEAFEN': {
			const userId = resolveTargetUser(action_config, event);
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			if (!member.voice.channelId) {
				throw new Error('Member is not in a voice channel');
			}

			await member.voice.setDeaf(true, reason);
			return { userId, reason };
		}

		case 'SERVER_UNDEAFEN': {
			const userId = resolveTargetUser(action_config, event);
			const reason =
				automation.processed_reason || action_config.reason || 'Automated action';

			if (!userId) throw new Error('Missing user ID');

			const guild = await client.guilds.fetch(event.guild_id);
			if (!guild) throw new Error('Guild not found');

			const member = await guild.members.fetch(userId);
			if (!member) throw new Error('Member not found');

			if (!member.voice.channelId) {
				throw new Error('Member is not in a voice channel');
			}

			await member.voice.setDeaf(false, reason);
			return { userId, reason };
		}

		default:
			throw new Error(`Unknown action type: ${action_type}`);
	}
}

/**
 * Create the Discord client with all necessary intents
 */
function createClient() {
	return new Client({
		intents: [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMembers,
			GatewayIntentBits.GuildModeration,
			GatewayIntentBits.GuildEmojisAndStickers,
			GatewayIntentBits.GuildIntegrations,
			GatewayIntentBits.GuildWebhooks,
			GatewayIntentBits.GuildInvites,
			GatewayIntentBits.GuildVoiceStates,
			GatewayIntentBits.GuildPresences,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.GuildMessageReactions,
			GatewayIntentBits.GuildMessageTyping,
			GatewayIntentBits.DirectMessages,
			GatewayIntentBits.DirectMessageReactions,
			GatewayIntentBits.MessageContent,
			GatewayIntentBits.GuildScheduledEvents,
			GatewayIntentBits.AutoModerationConfiguration,
			GatewayIntentBits.AutoModerationExecution,
		],
		partials: [
			Partials.Channel,
			Partials.Message,
			Partials.Reaction,
			Partials.User,
			Partials.GuildMember,
		],
	});
}

/**
 * Extract user information including avatar for logging
 * @param {Discord.User|Discord.PartialUser} user - Discord user object
 * @returns {Object} Object with id, name, is_bot, avatar, and discriminator
 */
function getUserLogInfo(user) {
	if (!user) return {};
	return {
		id: user.id,
		name: user.tag || user.username || 'Unknown User',
		is_bot: user.bot || false,
		avatar: user.avatar || null,
		discriminator: user.discriminator || '0',
	};
}

/**
 * Get the best avatar representation for log storage.
 * Uses display avatar URL so guild-specific profile images are preserved.
 * @param {Discord.GuildMember} member
 * @returns {string|null}
 */
function getMemberAvatarForLog(member) {
	if (!member) return null;
	return member.displayAvatarURL?.({ size: 128 }) || member.user?.avatar || null;
}

/**
 * Set up all event handlers
 */
function setupEventHandlers(client, logFn) {
	// ===== MEMBER EVENTS =====

	/**
	 * Members we believe are still waiting at the door, and members we have already
	 * welcomed.
	 *
	 * In memory on purpose: this is a hint that repairs a blind spot, not a source
	 * of truth. The cost of losing it on restart is that one acceptance may go
	 * unnoticed if `oldMember` is also partial at that moment — the same failure we
	 * had unconditionally before. The cost of a stale entry is bounded by the prune
	 * below.
	 */
	const pendingMembers = new Set<string>();
	const rulesAccepted = new Set<string>();
	/**
	 * Members we have SEEN without Onboarding finished (at join, or in the cache at start-up).
	 * Only these can be welcomed through the onboarding door when `oldMember` is a partial.
	 * Without it a partial old member reads as "not onboarded", so any later change to a
	 * long-standing member (avatar, nickname, timeout) looked like a fresh onboarding and
	 * sent the welcome again.
	 */
	const awaitingOnboarding = new Set<string>();
	const MAX_TRACKED_MEMBERS = 5000;

	/** Bounded so a long-running gateway cannot grow these without limit. */
	function pruneMemberTracking() {
		for (const set of [pendingMembers, rulesAccepted, awaitingOnboarding]) {
			while (set.size > MAX_TRACKED_MEMBERS) {
				set.delete(set.values().next().value as string);
			}
		}
	}

	/**
	 * Whether Discord considers this member to have finished Onboarding.
	 *
	 * Defensive: `flags` is absent on a partial member, and reading it off one must
	 * report "we don't know" as false rather than throwing inside an event handler.
	 */
	function hasCompletedOnboarding(member: any): boolean {
		try {
			return Boolean(member?.flags?.has?.(GuildMemberFlags.CompletedOnboarding));
		} catch {
			return false;
		}
	}

	/** Remember who is mid-screening, so a later partial `oldMember` isn't fatal. */
	function trackPendingMember(member: any) {
		if (member?.pending === true) {
			pendingMembers.add(`${member.guild.id}:${member.user.id}`);
		}
		if (member?.partial !== true && member?.flags != null && !hasCompletedOnboarding(member)) {
			awaitingOnboarding.add(`${member.guild.id}:${member.user.id}`);
		}
		pruneMemberTracking();
	}

	/**
	 * Register a guild's commands the moment SpaceBot joins it.
	 *
	 * A server's command set only ever reached Discord on a command write, so a
	 * freshly invited bot had no commands until an admin saved one — including
	 * `/help`, which is the first thing anybody types.
	 *
	 * GuildCreate also fires for every guild while the gateway is starting up,
	 * which is not a join and must not trigger a full sync per guild. Those all
	 * arrive before the client is ready, so that is the line.
	 */
	client.on(Events.GuildCreate, async (guild) => {
		if (!client.isReady()) return;

		void raiseSuperadminAlert('server_joined', guild);

		try {
			const response = await fetch(`${API_BASE}/api/guilds/${guild.id}/sync-commands`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
				},
			});

			if (!response.ok) {
				log.warn(
					`[Commands] Could not register commands for new guild ${guild.id}: ${response.status}`
				);
				return;
			}

			const result = await response.json();
			log.info(
				`[Commands] Joined ${guild.name} — registered ${result?.registered} command(s)`
			);
		} catch (error) {
			log.warn(`[Commands] Join sync failed for guild ${guild.id}: ${error.message}`);
		}
	});

	// A GuildDelete with `available === false` is a Discord outage, not a removal.
	client.on(Events.GuildDelete, async (guild) => {
		if (guild.available === false) return;
		void raiseSuperadminAlert('server_left', guild);
	});

	client.on(Events.GuildMemberAdd, async (member) => {
		trackPendingMember(member);

		const userInfo = getUserLogInfo(member.user);
		await logFn({
			guild_id: member.guild.id,
			event_type: 'MEMBER_JOIN',
			event_category: 'member',
			actor_id: userInfo.id,
			actor_name: member.user.tag,
			actor_is_bot: member.user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			details: {
				accountCreated: member.user.createdAt?.toISOString(),
				bot: member.user.bot,
				joinedAt: member.joinedAt?.toISOString(),
			},
		});
	});

	client.on(Events.GuildMemberRemove, async (member) => {
		const key = `${member.guild.id}:${member.user.id}`;
		pendingMembers.delete(key);
		rulesAccepted.delete(key);
		awaitingOnboarding.delete(key);

		const userInfo = getUserLogInfo(member.user);
		await logFn({
			guild_id: member.guild.id,
			event_type: 'MEMBER_LEAVE',
			event_category: 'member',
			actor_id: member.user.id,
			actor_name: member.user.tag,
			actor_is_bot: member.user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			details: {
				roles: member.roles?.cache.map((r) => r.name) || [],
				joinedAt: member.joinedAt?.toISOString(),
			},
		});
	});

	client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
		const changes: Record<string, any> = {};
		const memberKey = `${newMember.guild.id}:${newMember.user.id}`;

		// "Did this member just get through the door?"
		//
		// Harder than it looks, for two reasons.
		//
		// 1. `oldMember` is often a PARTIAL. discord.js only has a previous state
		//    if the member was cached, which they are not after a restart or a
		//    shard reconnect until something touches them. On a partial,
		//    `pending` is null — so `oldMember.pending === true` is false and a
		//    genuine acceptance is invisible. Hence `pendingMembers`, which we
		//    maintain ourselves from joins and from the cache at startup.
		//
		// 2. There are TWO doors. Membership Screening flips `pending`, but
		//    Discord's newer Onboarding flow flips the COMPLETED_ONBOARDING flag
		//    instead — and a member can finish onboarding while `pending` stays
		//    true forever. That is not hypothetical: it is why a member showed
		//    "Agreed to Rules ✓" in Discord's own Mod View while the bot saw
		//    nothing at all and the welcome message never fired.
		const wasPending = oldMember.pending === true || pendingMembers.has(memberKey);
		const screeningPassed = wasPending && newMember.pending === false;

		// Only a member we know had NOT finished Onboarding can have just finished it. A partial
		// old member says nothing (its flags are missing), so there we rely on what we saw
		// earlier. Guessing "not onboarded" here is what welcomed people again and again.
		const oldKnown = oldMember.partial !== true && oldMember.flags != null;
		const wasAwaiting = oldKnown
			? !hasCompletedOnboarding(oldMember)
			: awaitingOnboarding.has(memberKey);
		const completedOnboardingNow = hasCompletedOnboarding(newMember) && wasAwaiting;

		if ((screeningPassed || completedOnboardingNow) && !rulesAccepted.has(memberKey)) {
			// Both doors report as `rules_accepted` so existing automations keep
			// working untouched; `via` records which one actually opened.
			changes.rules_accepted = true;
			changes.rules_accepted_via = screeningPassed ? 'membership_screening' : 'onboarding';
			// What we saw when we decided, so a repeat welcome can be explained from the log.
			changes.rules_accepted_seen = {
				old_partial: oldMember.partial === true,
				old_flags: oldMember.flags?.bitfield ?? null,
				new_flags: newMember.flags?.bitfield ?? null,
				old_pending: oldMember.pending ?? null,
				new_pending: newMember.pending ?? null,
				was_awaiting: wasAwaiting,
				was_pending: wasPending,
			};

			// Either signal can arrive, then the other — without this the member
			// gets welcomed twice.
			rulesAccepted.add(memberKey);
			pendingMembers.delete(memberKey);
			awaitingOnboarding.delete(memberKey);
			pruneMemberTracking();
		}

		if (oldMember.nickname !== newMember.nickname) {
			changes.nickname = { old: oldMember.nickname, new: newMember.nickname };
		}

		const oldRoles = oldMember.roles?.cache.map((r) => r.id) || [];
		const newRoles = newMember.roles?.cache.map((r) => r.id) || [];
		const addedRoles = newRoles.filter((r) => !oldRoles.includes(r));
		const removedRoles = oldRoles.filter((r) => !newRoles.includes(r));

		if (addedRoles.length > 0) {
			const userInfo = getUserLogInfo(newMember.user);
			for (const roleId of addedRoles) {
				const role = newMember.guild.roles.cache.get(roleId);
				await logFn({
					guild_id: newMember.guild.id,
					event_type: 'MEMBER_ROLE_ADD',
					event_category: 'role',
					actor_id: newMember.user.id,
					actor_name: newMember.user.tag,
					actor_is_bot: newMember.user.bot || false,
					actor_avatar: userInfo.avatar,
					actor_discriminator: userInfo.discriminator,
					target_id: newMember.user.id,
					target_name: newMember.user.tag,
					details: {
						roleId: roleId,
						roleName: role?.name || 'Unknown',
					},
				});
			}
		}

		if (removedRoles.length > 0) {
			const userInfo = getUserLogInfo(newMember.user);
			for (const roleId of removedRoles) {
				const role = oldMember.guild.roles.cache.get(roleId);
				await logFn({
					guild_id: newMember.guild.id,
					event_type: 'MEMBER_ROLE_REMOVE',
					event_category: 'role',
					actor_id: newMember.user.id,
					actor_name: newMember.user.tag,
					actor_is_bot: newMember.user.bot || false,
					actor_avatar: userInfo.avatar,
					actor_discriminator: userInfo.discriminator,
					target_id: newMember.user.id,
					target_name: newMember.user.tag,
					details: {
						roleId: roleId,
						roleName: role?.name || 'Unknown',
					},
				});
			}
		}

		if (Object.keys(changes).length > 0) {
			const userInfo = getUserLogInfo(newMember.user);
			await logFn({
				guild_id: newMember.guild.id,
				event_type: 'MEMBER_UPDATE',
				event_category: 'member',
				actor_id: newMember.user.id,
				actor_name: newMember.user.tag,
				actor_is_bot: newMember.user.bot || false,
				actor_avatar: userInfo.avatar,
				actor_discriminator: userInfo.discriminator,
				target_id: newMember.user.id,
				target_name: newMember.user.tag,
				details: changes,
			});
		}
	});

	// ===== MODERATION EVENTS =====

	client.on(Events.GuildBanAdd, async (ban) => {
		// Try to determine who banned the member via audit logs
		let actor = null;
		try {
			const auditLogs = await ban.guild.fetchAuditLogs({
				type: AuditLogEvent.MemberBanAdd,
				limit: 5,
			});
			const entry = auditLogs.entries.find(
				(e) => e.target?.id === ban.user.id && Date.now() - e.createdTimestamp < 5000
			);
			if (entry) {
				const actorInfo = getUserLogInfo(entry.executor);
				actor = {
					id: actorInfo.id,
					name: actorInfo.name,
					is_bot: actorInfo.is_bot,
					avatar: actorInfo.avatar,
					discriminator: actorInfo.discriminator,
				};
			}
		} catch {
			// Bot may lack VIEW_AUDIT_LOG permission — fall through
		}

		await logFn({
			guild_id: ban.guild.id,
			event_type: 'MEMBER_BAN',
			event_category: 'moderation',
			actor_id: actor?.id || null,
			actor_name: actor?.name || null,
			actor_is_bot: actor?.is_bot || false,
			actor_avatar: actor?.avatar || null,
			actor_discriminator: actor?.discriminator || '0',
			target_id: ban.user.id,
			target_name: ban.user.tag,
			details: {
				reason: ban.reason || 'No reason provided',
			},
		});
	});

	client.on(Events.GuildBanRemove, async (ban) => {
		// Try to determine who unbanned the member via audit logs
		let actor = null;
		try {
			const auditLogs = await ban.guild.fetchAuditLogs({
				type: AuditLogEvent.MemberBanRemove,
				limit: 5,
			});
			const entry = auditLogs.entries.find(
				(e) => e.target?.id === ban.user.id && Date.now() - e.createdTimestamp < 5000
			);
			if (entry) {
				const actorInfo = getUserLogInfo(entry.executor);
				actor = {
					id: actorInfo.id,
					name: actorInfo.name,
					is_bot: actorInfo.is_bot,
					avatar: actorInfo.avatar,
					discriminator: actorInfo.discriminator,
				};
			}
		} catch {
			// Bot may lack VIEW_AUDIT_LOG permission — fall through
		}

		await logFn({
			guild_id: ban.guild.id,
			event_type: 'MEMBER_UNBAN',
			event_category: 'moderation',
			actor_id: actor?.id || null,
			actor_name: actor?.name || null,
			actor_is_bot: actor?.is_bot || false,
			actor_avatar: actor?.avatar || null,
			actor_discriminator: actor?.discriminator || '0',
			target_id: ban.user.id,
			target_name: ban.user.tag,
		});
	});

	// ===== MESSAGE EVENTS =====

	client.on(Events.MessageCreate, async (message) => {
		log.debug(
			`[DEBUG] MessageCreate received from ${message.author?.tag} in ${
				message.guild?.name || 'DM'
			}`
		);

		// Handle DMs separately - AI chat for bot managers
		if (!message.guild) {
			try {
				await handleDirectMessage(message, client);
			} catch (error) {
				log.error('[DM] Error handling DM:', error.message);
			}
			return;
		}

		void handleOutsiderMessage(message);

		// Shiritori: a word in the Chain channel, or a turn in a running round.
		const shiritoriText = stripBotMention(message.content, client.user?.id, [
			message.guild.members?.me?.roles?.botRole?.id,
		]);
		if (
			!message.author?.bot &&
			shiritoriChannels.has(message.channelId) &&
			couldBeAMove(shiritoriText.content)
		) {
			forwardShiritoriMessage(message, shiritoriText);
		} else if (isShiritoriCard(message, client.user?.id)) {
			wakeShiritoriPolling();
		}

		log.debug(`[DEBUG] Logging message event for guild ${message.guild.id}`);
		log.debug(
			`[DEBUG] Message type: ${message.type}, author: ${message.author?.tag}, has interaction: ${!!message.interaction}, has interactionMetadata: ${!!message.interactionMetadata}`
		);

		// Detect slash command usage from ANY bot (including other bots)
		// MessageType.ChatInputCommand (20) = slash commands
		// MessageType.ContextMenuCommand (23) = context menu commands
		if (
			message.type === MessageType.ChatInputCommand ||
			message.type === MessageType.ContextMenuCommand
		) {
			// In discord.js v14.14+, message.interaction is deprecated in favor of message.interactionMetadata
			// We check both for backwards compatibility
			const interaction = message.interaction || message.interactionMetadata;
			log.debug(`[DEBUG] Slash command detected! interaction:`, interaction);

			if (interaction) {
				// Handle both old (interaction.user) and new (interactionMetadata.user) structures
				const userId = interaction.user?.id || interaction.userId;
				const userName =
					interaction.user?.tag || interaction.user?.username || 'Unknown User';
				const cmdName = interaction.commandName || interaction.name || 'unknown';

				log.debug(`[DEBUG] Logging SLASH_COMMAND_USE: ${cmdName} by ${userName}`);

				// Extract embed texts for success/failure detection
				const cmdEmbedTexts = message.embeds.map((embed) => {
					const parts = [];
					if (embed.title) parts.push(embed.title);
					if (embed.description) parts.push(embed.description);
					if (embed.footer?.text) parts.push(embed.footer.text);
					embed.fields?.forEach((f) => {
						parts.push(f.name);
						parts.push(f.value);
					});
					return parts.join(' ');
				});

				// First mentioned non-bot user (often the command invoker mentioned in bot response)
				const cmdMentionedUsers = message.mentions.users.map((u) => ({
					id: u.id,
					tag: u.tag,
					bot: u.bot,
				}));
				const firstCmdMentionedHuman = cmdMentionedUsers.find((u) => !u.bot);

				await logFn({
					guild_id: message.guild.id,
					event_type: 'SLASH_COMMAND_USE',
					event_category: 'interaction',
					actor_id: userId,
					actor_name: userName,
					actor_is_bot: false,
					actor_avatar: null,
					actor_discriminator: '0',
					target_id: message.author.id, // The bot that responded
					target_name: message.author.tag || message.author.username,
					channel_id: message.channel.id,
					channel_name: message.channel.name,
					details: {
						commandName: cmdName,
						commandType:
							message.type === MessageType.ChatInputCommand
								? 'slash'
								: 'context_menu',
						botId: message.author.id,
						botName: message.author.tag || message.author.username,
						messageId: message.id,
						isExternalBot: message.author.id !== message.client.user?.id,
						// Include content and embeds for success/failure detection
						content: message.content?.substring(0, 500) || '',
						embedTexts: cmdEmbedTexts,
						hasEmbeds: message.embeds.length > 0,
						embedCount: message.embeds.length,
						// Include mentioned user (useful for thanking bumpers, etc.)
						mentionedUserId: firstCmdMentionedHuman?.id || null,
						mentionedUserTag: firstCmdMentionedHuman?.tag || null,
					},
				});
			}
		}

		// Extract mentioned users (useful for detecting who triggered bot responses like Disboard bumps)
		const mentionedUsers = message.mentions.users.map((u) => ({
			id: u.id,
			tag: u.tag,
			bot: u.bot,
		}));

		// Extract text from embeds for filtering
		const embedTexts = message.embeds.map((embed) => {
			const parts = [];
			if (embed.title) parts.push(embed.title);
			if (embed.description) parts.push(embed.description);
			if (embed.footer?.text) parts.push(embed.footer.text);
			embed.fields?.forEach((f) => {
				parts.push(f.name);
				parts.push(f.value);
			});
			return parts.join(' ');
		});

		// First mentioned non-bot user (often the command invoker for bot responses)
		const firstMentionedHuman = mentionedUsers.find((u) => !u.bot);

		await logFn({
			guild_id: message.guild.id,
			event_type: 'MESSAGE_CREATE',
			event_category: 'message',
			actor_id: message.author.id,
			actor_name: message.author.tag,
			actor_is_bot: message.author.bot || false,
			actor_avatar: message.author.avatar || null,
			actor_discriminator: message.author.discriminator || '0',
			// Target is the first mentioned human (useful for bot response automations)
			target_id: firstMentionedHuman?.id || null,
			target_name: firstMentionedHuman?.tag || null,
			channel_id: message.channel.id,
			channel_name: message.channel.name,
			details: {
				messageId: message.id,
				content: message.content?.substring(0, 500) || '',
				contentLength: message.content?.length || 0,
				hasAttachments: message.attachments.size > 0,
				attachmentCount: message.attachments.size,
				hasEmbeds: message.embeds.length > 0,
				embedCount: message.embeds.length,
				embedTexts: embedTexts,
				isReply: !!message.reference,
				mentionCount: message.mentions.users.size,
				mentionedUsers: mentionedUsers,
				isBot: message.author.bot || false,
				isOwnBot: message.author.id === message.client.user?.id,
				actor_roles: message.member?.roles?.cache.map((r) => r.id) || [],
			},
		});
	});

	client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
		if (!newMessage.guild) return;

		// Check if this is a slash command response that now has embeds
		// Many bots (like DISBOARD) use deferred responses - they send an initial message
		// then edit it to add the actual result embed
		if (
			(newMessage.type === MessageType.ChatInputCommand ||
				newMessage.type === MessageType.ContextMenuCommand) &&
			newMessage.embeds.length > 0 &&
			(!oldMessage.embeds || oldMessage.embeds.length === 0)
		) {
			// This is a slash command response that just got its embed added
			const interaction = newMessage.interaction || newMessage.interactionMetadata;

			if (interaction) {
				const userId = interaction.user?.id || interaction.userId;
				const userName =
					interaction.user?.tag || interaction.user?.username || 'Unknown User';
				const cmdName = interaction.commandName || interaction.name || 'unknown';

				// Extract embed texts for success/failure detection
				const embedTexts = newMessage.embeds.map((embed) => {
					const parts = [];
					if (embed.title) parts.push(embed.title);
					if (embed.description) parts.push(embed.description);
					if (embed.footer?.text) parts.push(embed.footer.text);
					embed.fields?.forEach((f) => {
						parts.push(f.name);
						parts.push(f.value);
					});
					return parts.join(' ');
				});

				// First mentioned non-bot user
				const mentionedUsers = newMessage.mentions.users.map((u) => ({
					id: u.id,
					tag: u.tag,
					bot: u.bot,
				}));
				const firstMentionedHuman = mentionedUsers.find((u) => !u.bot);

				log.debug(
					`[DEBUG] Slash command response updated with embed: ${cmdName} by ${userName}`
				);
				log.debug(`[DEBUG] Embed texts: ${JSON.stringify(embedTexts)}`);

				// Log as SLASH_COMMAND_RESPONSE - this is the actual result of the command
				await logFn({
					guild_id: newMessage.guild.id,
					event_type: 'SLASH_COMMAND_RESPONSE',
					event_category: 'interaction',
					actor_id: userId,
					actor_name: userName,
					actor_is_bot: false,
					actor_avatar: null,
					actor_discriminator: '0',
					target_id: newMessage.author.id, // The bot that responded
					target_name: newMessage.author.tag || newMessage.author.username,
					channel_id: newMessage.channel.id,
					channel_name: newMessage.channel.name,
					details: {
						commandName: cmdName,
						commandType:
							newMessage.type === MessageType.ChatInputCommand
								? 'slash'
								: 'context_menu',
						botId: newMessage.author.id,
						botName: newMessage.author.tag || newMessage.author.username,
						messageId: newMessage.id,
						isExternalBot: newMessage.author.id !== newMessage.client.user?.id,
						content: newMessage.content?.substring(0, 500) || '',
						embedTexts: embedTexts,
						hasEmbeds: true,
						embedCount: newMessage.embeds.length,
						mentionedUserId: firstMentionedHuman?.id || null,
						mentionedUserTag: firstMentionedHuman?.tag || null,
					},
				});
			}
		}

		// Extract embed texts for regular message update logging
		const updateEmbedTexts = newMessage.embeds.map((embed) => {
			const parts = [];
			if (embed.title) parts.push(embed.title);
			if (embed.description) parts.push(embed.description);
			if (embed.footer?.text) parts.push(embed.footer.text);
			embed.fields?.forEach((f) => {
				parts.push(f.name);
				parts.push(f.value);
			});
			return parts.join(' ');
		});

		await logFn({
			guild_id: newMessage.guild.id,
			event_type: 'MESSAGE_UPDATE',
			event_category: 'message',
			actor_id: newMessage.author?.id,
			actor_name: newMessage.author?.tag,
			actor_is_bot: newMessage.author?.bot || false,
			actor_avatar: newMessage.author?.avatar || null,
			actor_discriminator: newMessage.author?.discriminator || '0',
			channel_id: newMessage.channel.id,
			channel_name: newMessage.channel.name,
			details: {
				messageId: newMessage.id,
				oldContentLength: oldMessage.content?.length,
				newContentLength: newMessage.content?.length,
				hasEmbeds: newMessage.embeds.length > 0,
				embedCount: newMessage.embeds.length,
				embedTexts: updateEmbedTexts,
				isBot: newMessage.author?.bot || false,
				isOwnBot: newMessage.author?.id === newMessage.client.user?.id,
			},
		});
	});

	client.on(Events.MessageDelete, async (message) => {
		if (!message.guild) return;

		// Try to determine who deleted the message via audit logs
		let deletedBy = null;
		try {
			const auditLogs = await message.guild.fetchAuditLogs({
				type: AuditLogEvent.MessageDelete,
				limit: 5,
			});
			const entry = auditLogs.entries.find(
				(e) =>
					e.target?.id === message.author?.id &&
					e.extra?.channel?.id === message.channel.id &&
					Date.now() - e.createdTimestamp < 5000
			);
			if (entry) {
				deletedBy = { id: entry.executor.id, name: entry.executor.tag };
			}
		} catch {
			// Bot may lack VIEW_AUDIT_LOG permission — fall through
		}

		// If no audit log entry, the author likely deleted their own message
		const actorId = deletedBy?.id || message.author?.id;
		const actorName = deletedBy?.name || message.author?.tag || 'Unknown';
		const actorIsBot = deletedBy ? false : message.author?.bot || false;
		const actorAvatar = deletedBy ? null : message.author?.avatar || null;
		const actorDiscriminator = deletedBy ? '0' : message.author?.discriminator || '0';

		await logFn({
			guild_id: message.guild.id,
			event_type: 'MESSAGE_DELETE',
			event_category: 'message',
			actor_id: actorId,
			actor_name: actorName,
			actor_is_bot: actorIsBot,
			actor_avatar: actorAvatar,
			actor_discriminator: actorDiscriminator,
			target_id: message.author?.id,
			target_name: message.author?.tag,
			channel_id: message.channel.id,
			channel_name: message.channel.name,
			details: {
				messageId: message.id,
				content: message.content || null,
				hadAttachments: message.attachments?.size > 0,
			},
		});
	});

	client.on(Events.MessageBulkDelete, async (messages, channel) => {
		const guild = channel.guild;
		if (!guild) return;

		await logFn({
			guild_id: guild.id,
			event_type: 'MESSAGE_BULK_DELETE',
			event_category: 'message',
			channel_id: channel.id,
			channel_name: channel.name,
			details: {
				count: messages.size,
			},
		});
	});

	// ===== VOICE EVENTS =====

	client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
		const guild = newState.guild || oldState.guild;
		if (!guild) return;

		const guildId = guild.id;
		const member = newState.member || oldState.member || null;
		const user = member?.user || null;
		const actorId = user?.id || newState.id || oldState.id || null;
		const actorName = user?.tag || user?.username || member?.displayName || 'Unknown member';
		const actorIsBot = user?.bot || false;
		const actorDiscriminator = user?.discriminator || '0';
		const actorAvatar = getMemberAvatarForLog(member) || user?.avatar || null;
		const actorRoles = member?.roles?.cache?.map((r) => r.id) || [];
		const scheduleLiveVoiceSync = () => {
			syncGuildLiveVoiceSnapshot(guild, 'voice_state_update');
		};

		// User joined a voice channel
		if (!oldState.channel && newState.channel) {
			await logFn({
				guild_id: guildId,
				event_type: 'VOICE_JOIN',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: newState.channel.id,
				channel_name: newState.channel.name,
				details: {
					...voiceChannelRoster(guild, newState.channel),
					selfMute: newState.selfMute,
					selfDeaf: newState.selfDeaf,
					streaming: newState.streaming,
					selfVideo: newState.selfVideo,
					actor_roles: actorRoles,
				},
			});
			scheduleLiveVoiceSync();
			await emitVoiceOccupancy(guild, newState.channel, 1, actorIsBot);
			// A timebox mute/deafen that outlived its session comes off now they are back.
			if (actorId && !actorIsBot)
				void liftTimeboxOnJoin(guildId, actorId, newState.channel.id);
			// A join-to-create lobby turns this join into a new room.
			if (member) {
				void handleLobbyJoin(guild, member, newState.channel.id);
			}
			if (member && !actorIsBot) void handleReleaseJoin(guild, member, newState.channel.id);
			return; // Don't check for state changes on initial join
		}

		// User left a voice channel
		if (oldState.channel && !newState.channel) {
			// Log video/streaming stop events if they were active when leaving
			if (oldState.selfVideo) {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_VIDEO_STOP',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_is_bot: actorIsBot,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: oldState.channel.id,
					channel_name: oldState.channel.name,
					details: { videoEnabled: false, reason: 'left_channel' },
				});
			}
			if (oldState.streaming) {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_STREAM_STOP',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_is_bot: actorIsBot,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: oldState.channel.id,
					channel_name: oldState.channel.name,
					details: { streaming: false, reason: 'left_channel' },
				});
			}

			await logFn({
				guild_id: guildId,
				event_type: 'VOICE_LEAVE',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: oldState.channel.id,
				channel_name: oldState.channel.name,
				details: {
					...voiceChannelRoster(guild, oldState.channel),
					// Include final state when leaving
					wasMuted: oldState.selfMute,
					wasDeafened: oldState.selfDeaf,
					wasStreaming: oldState.streaming,
					hadVideo: oldState.selfVideo,
					actor_roles: actorRoles,
				},
			});
			scheduleLiveVoiceSync();
			await emitVoiceOccupancy(guild, oldState.channel, -1, actorIsBot);
			if (!actorIsBot) void handleVoiceChatCleanup(guild, actorId, oldState.channel);
			return;
		}

		// User moved between voice channels
		if (oldState.channel && newState.channel && oldState.channel.id !== newState.channel.id) {
			// Log video/streaming stop events if they were active when moving
			if (oldState.selfVideo) {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_VIDEO_STOP',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_is_bot: actorIsBot,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: oldState.channel.id,
					channel_name: oldState.channel.name,
					details: { videoEnabled: false, reason: 'moved_channel' },
				});
			}
			if (oldState.streaming) {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_STREAM_STOP',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_is_bot: actorIsBot,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: oldState.channel.id,
					channel_name: oldState.channel.name,
					details: { streaming: false, reason: 'moved_channel' },
				});
			}

			await logFn({
				guild_id: guildId,
				event_type: 'VOICE_MOVE',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: newState.channel.id,
				channel_name: newState.channel.name,
				details: {
					...voiceChannelRoster(guild, newState.channel),
					fromChannelId: oldState.channel.id,
					fromChannelName: oldState.channel.name,
					actor_roles: actorRoles,
				},
			});
			await emitVoiceOccupancy(guild, oldState.channel, -1, actorIsBot);
			await emitVoiceOccupancy(guild, newState.channel, 1, actorIsBot);
			// Moving out of a cleanup channel is leaving it.
			if (!actorIsBot) void handleVoiceChatCleanup(guild, actorId, oldState.channel);
			if (member && !actorIsBot) void handleReleaseJoin(guild, member, newState.channel.id);
			// Moving out of a place the server holds, or between channels, settles a pending lift.
			if (actorId && !actorIsBot)
				void liftTimeboxOnJoin(guildId, actorId, newState.channel.id, false);
		}

		// ===== VOICE STATE CHANGES (while in a channel) =====
		const channel = newState.channel || oldState.channel;
		if (!channel) return;

		// Camera toggled (selfVideo)
		if (oldState.selfVideo !== newState.selfVideo) {
			await logFn({
				guild_id: guildId,
				event_type: newState.selfVideo ? 'VOICE_VIDEO_START' : 'VOICE_VIDEO_STOP',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					videoEnabled: newState.selfVideo,
				},
			});
		}

		// Screen share / streaming toggled
		if (oldState.streaming !== newState.streaming) {
			await logFn({
				guild_id: guildId,
				event_type: newState.streaming ? 'VOICE_STREAM_START' : 'VOICE_STREAM_STOP',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					streaming: newState.streaming,
				},
			});
		}

		// Self mute toggled
		if (oldState.selfMute !== newState.selfMute) {
			await logFn({
				guild_id: guildId,
				event_type: newState.selfMute ? 'VOICE_SELF_MUTE' : 'VOICE_SELF_UNMUTE',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					selfMute: newState.selfMute,
				},
			});
		}

		// Self deafen toggled
		if (oldState.selfDeaf !== newState.selfDeaf) {
			await logFn({
				guild_id: guildId,
				event_type: newState.selfDeaf ? 'VOICE_SELF_DEAFEN' : 'VOICE_SELF_UNDEAFEN',
				event_category: 'voice',
				actor_id: actorId,
				actor_name: actorName,
				actor_is_bot: actorIsBot,
				actor_avatar: actorAvatar,
				actor_discriminator: actorDiscriminator,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					selfDeaf: newState.selfDeaf,
				},
			});
		}

		// Server mute toggled (by admin/moderator)
		if (oldState.serverMute !== newState.serverMute) {
			await logFn({
				guild_id: guildId,
				event_type: newState.serverMute ? 'VOICE_SERVER_MUTE' : 'VOICE_SERVER_UNMUTE',
				event_category: 'voice',
				target_id: actorId,
				target_name: actorName,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					serverMute: newState.serverMute,
				},
			});
		}

		// Server deafen toggled (by admin/moderator)
		if (oldState.serverDeaf !== newState.serverDeaf) {
			await logFn({
				guild_id: guildId,
				event_type: newState.serverDeaf ? 'VOICE_SERVER_DEAFEN' : 'VOICE_SERVER_UNDEAFEN',
				event_category: 'voice',
				target_id: actorId,
				target_name: actorName,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					serverDeaf: newState.serverDeaf,
				},
			});
		}

		// Stage channel: suppress toggled (speaker permission)
		if (oldState.suppress !== newState.suppress) {
			await logFn({
				guild_id: guildId,
				event_type: newState.suppress ? 'VOICE_STAGE_SUPPRESS' : 'VOICE_STAGE_UNSUPPRESS',
				event_category: 'voice',
				target_id: actorId,
				target_name: actorName,
				channel_id: channel.id,
				channel_name: channel.name,
				details: {
					suppress: newState.suppress,
					// When unsuppressed, user becomes a speaker in Stage
					isSpeaker: !newState.suppress,
				},
			});
		}

		// Stage channel: request to speak
		if (oldState.requestToSpeakTimestamp !== newState.requestToSpeakTimestamp) {
			if (newState.requestToSpeakTimestamp) {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_STAGE_REQUEST_TO_SPEAK',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: channel.id,
					channel_name: channel.name,
					details: {
						requestedAt: newState.requestToSpeakTimestamp.toISOString(),
					},
				});
			} else {
				await logFn({
					guild_id: guildId,
					event_type: 'VOICE_STAGE_REQUEST_CANCELLED',
					event_category: 'voice',
					actor_id: actorId,
					actor_name: actorName,
					actor_avatar: actorAvatar,
					actor_discriminator: actorDiscriminator,
					channel_id: channel.id,
					channel_name: channel.name,
				});
			}
		}

		scheduleLiveVoiceSync();
	});

	// ===== CHANNEL EVENTS =====

	client.on(Events.ChannelCreate, async (channel) => {
		if (!channel.guild) return;

		await logFn({
			guild_id: channel.guild.id,
			event_type: 'CHANNEL_CREATE',
			event_category: 'channel',
			channel_id: channel.id,
			channel_name: channel.name,
			details: {
				type: channel.type,
				parentId: channel.parentId,
			},
		});

		scheduleGuildChannelSync(channel.guild, 'channel_create');
	});

	client.on(Events.ChannelDelete, async (channel) => {
		if (!channel.guild) return;

		// A member-owned room deleted by hand must not stay `active`, or it
		// counts against its owner's cap and the reaper keeps retrying it.
		void reportChannelDeleted(channel.guild.id, channel.id);

		await logFn({
			guild_id: channel.guild.id,
			event_type: 'CHANNEL_DELETE',
			event_category: 'channel',
			channel_id: channel.id,
			channel_name: channel.name,
			details: {
				type: channel.type,
			},
		});

		scheduleGuildChannelSync(channel.guild, 'channel_delete');
	});

	client.on(Events.ChannelUpdate, async (oldChannel, newChannel) => {
		if (!newChannel.guild) return;

		const changes: Record<string, any> = {};
		if (oldChannel.name !== newChannel.name) {
			changes.name = { old: oldChannel.name, new: newChannel.name };
		}

		if (Object.keys(changes).length > 0) {
			await logFn({
				guild_id: newChannel.guild.id,
				event_type: 'CHANNEL_UPDATE',
				event_category: 'channel',
				channel_id: newChannel.id,
				channel_name: newChannel.name,
				details: changes,
			});
		}

		// Unconditional, unlike the log above: a topic edit or a permission
		// change alters the directory without changing the name.
		scheduleGuildChannelSync(newChannel.guild, 'channel_update');
	});

	// ===== ROLE EVENTS =====

	client.on(Events.GuildRoleCreate, async (role) => {
		await logFn({
			guild_id: role.guild.id,
			event_type: 'ROLE_CREATE',
			event_category: 'role',
			details: {
				roleId: role.id,
				roleName: role.name,
				color: role.hexColor,
			},
		});
	});

	client.on(Events.GuildRoleDelete, async (role) => {
		await logFn({
			guild_id: role.guild.id,
			event_type: 'ROLE_DELETE',
			event_category: 'role',
			details: {
				roleId: role.id,
				roleName: role.name,
			},
		});
	});

	client.on(Events.GuildRoleUpdate, async (oldRole, newRole) => {
		// Editing @everyone's permissions can hide or reveal a dozen channels at
		// once and emits no channel event for any of them, so the directory is
		// resynced on any role change rather than trusted to stay current.
		if (oldRole.permissions?.bitfield !== newRole.permissions?.bitfield) {
			scheduleGuildChannelSync(newRole.guild, 'role_permissions_update');
		}

		const changes: Record<string, any> = {};
		if (oldRole.name !== newRole.name) {
			changes.name = { old: oldRole.name, new: newRole.name };
		}

		if (Object.keys(changes).length > 0) {
			await logFn({
				guild_id: newRole.guild.id,
				event_type: 'ROLE_UPDATE',
				event_category: 'role',
				details: {
					roleId: newRole.id,
					roleName: newRole.name,
					changes: changes,
				},
			});
		}
	});

	// ===== GUILD EVENTS =====

	client.on(Events.GuildUpdate, async (oldGuild, newGuild) => {
		const changes: Record<string, any> = {};
		if (oldGuild.name !== newGuild.name) {
			changes.name = { old: oldGuild.name, new: newGuild.name };
		}

		// A bot identity that follows the defaults follows the server's name and icon.
		if (oldGuild.name !== newGuild.name || oldGuild.icon !== newGuild.icon) {
			void fetch(`${API_BASE}/api/gateway/bot-identity/${newGuild.id}`, {
				method: 'POST',
				headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` },
			}).catch((err) => log.warn(`[BotIdentity] resync failed: ${err.message}`));
		}

		if (Object.keys(changes).length > 0) {
			await logFn({
				guild_id: newGuild.id,
				event_type: 'GUILD_UPDATE',
				event_category: 'guild',
				details: changes,
			});
		}
	});

	// ===== EMOJI EVENTS =====

	client.on(Events.GuildEmojiCreate, async (emoji) => {
		await logFn({
			guild_id: emoji.guild.id,
			event_type: 'EMOJI_CREATE',
			event_category: 'emoji',
			details: {
				emojiId: emoji.id,
				emojiName: emoji.name,
				animated: emoji.animated,
			},
		});
	});

	client.on(Events.GuildEmojiDelete, async (emoji) => {
		await logFn({
			guild_id: emoji.guild.id,
			event_type: 'EMOJI_DELETE',
			event_category: 'emoji',
			details: {
				emojiId: emoji.id,
				emojiName: emoji.name,
			},
		});
	});

	// ===== INVITE EVENTS =====

	client.on(Events.InviteCreate, async (invite) => {
		if (!invite.guild) return;

		await logFn({
			guild_id: invite.guild.id,
			event_type: 'INVITE_CREATE',
			event_category: 'invite',
			actor_id: invite.inviter?.id,
			actor_name: invite.inviter?.tag,
			channel_id: invite.channel?.id,
			channel_name: invite.channel?.name,
			details: {
				code: invite.code,
				maxUses: invite.maxUses,
				maxAge: invite.maxAge,
			},
		});
	});

	client.on(Events.InviteDelete, async (invite) => {
		if (!invite.guild) return;

		await logFn({
			guild_id: invite.guild.id,
			event_type: 'INVITE_DELETE',
			event_category: 'invite',
			channel_id: invite.channel?.id,
			channel_name: invite.channel?.name,
			details: {
				code: invite.code,
			},
		});
	});

	// ===== THREAD EVENTS =====

	client.on(Events.ThreadCreate, async (thread) => {
		if (!thread.guild) return;

		await logFn({
			guild_id: thread.guild.id,
			event_type: 'THREAD_CREATE',
			event_category: 'thread',
			actor_id: thread.ownerId,
			channel_id: thread.id,
			channel_name: thread.name,
			details: {
				parentId: thread.parentId,
			},
		});
	});

	client.on(Events.ThreadDelete, async (thread) => {
		if (!thread.guild) return;

		await logFn({
			guild_id: thread.guild.id,
			event_type: 'THREAD_DELETE',
			event_category: 'thread',
			channel_id: thread.id,
			channel_name: thread.name,
		});
	});

	// ===== REACTION EVENTS =====

	client.on(Events.MessageReactionAdd, async (reaction, user) => {
		if (!reaction.message.guild) return;
		if (user.bot) return;

		// Shiritori: a ❓ on a word that was part of the game asks for its definition. Every ❓
		// is sent on (they are rare); the site decides whether the message was a game word, which
		// is how a word from a round that has ended still works.
		if (isDefineReaction(reaction.emoji.name)) {
			void postShiritoriReaction(reaction.message, user.id, client.user?.id);
		}

		const userInfo = getUserLogInfo(user);
		await logFn({
			guild_id: reaction.message.guild.id,
			event_type: 'REACTION_ADD',
			event_category: 'reaction',
			actor_id: user.id,
			actor_name: user.tag,
			actor_is_bot: user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			channel_id: reaction.message.channel.id,
			channel_name: reaction.message.channel.name,
			details: {
				messageId: reaction.message.id,
				emoji: reaction.emoji.name,
				emojiId: reaction.emoji.id,
			},
		});
	});

	client.on(Events.MessageReactionRemove, async (reaction, user) => {
		if (!reaction.message.guild) return;
		if (user.bot) return;

		const userInfo = getUserLogInfo(user);
		await logFn({
			guild_id: reaction.message.guild.id,
			event_type: 'REACTION_REMOVE',
			event_category: 'reaction',
			actor_id: user.id,
			actor_name: user.tag,
			actor_is_bot: user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			channel_id: reaction.message.channel.id,
			channel_name: reaction.message.channel.name,
			details: {
				messageId: reaction.message.id,
				emoji: reaction.emoji.name,
			},
		});
	});

	// ===== INTERACTION EVENTS =====

	client.on(Events.InteractionCreate, async (interaction) => {
		if (!interaction.guild) return;

		if (interaction.isChatInputCommand()) {
			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'COMMAND_USE',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					commandName: interaction.commandName,
				},
			});
		} else if (interaction.isButton()) {
			const customId = interaction.customId;

			// Log the button click event
			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'BUTTON_CLICK',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					customId,
					messageId: interaction.message?.id,
				},
			});

			// Handle SpaceBot button actions (custom_id format: sb_{guildId}_{sourceId}_{buttonId})
			if (customId.startsWith('sb_')) {
				try {
					// Defer the reply while we process actions
					await interaction.deferReply({ ephemeral: true }).catch(() => {});

					const response = await fetch(
						`${API_BASE}/api/buttons/${interaction.guild.id}/click`,
						{
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
							},
							body: JSON.stringify({
								custom_id: customId,
								user_id: interaction.user.id,
								user_name: interaction.user.tag,
								channel_id: interaction.channel?.id,
								message_id: interaction.message?.id,
								guild_id: interaction.guild.id,
							}),
						}
					);

					if (response.ok) {
						const data = await response.json();

						// Execute the button's action sequence
						if (data.actions && data.actions.length > 0) {
							const event = {
								guild_id: interaction.guild.id,
								actor_id: interaction.user.id,
								actor_name: interaction.user.tag,
								channel_id: interaction.channel?.id,
								channel_name: interaction.channel?.name,
								event_type: 'BUTTON_CLICK',
								details: { customId, buttonLabel: data.buttonLabel },
								application_id:
									interaction.applicationId ||
									interaction.client?.application?.id,
								interaction_token: interaction.token,
								_bot_token: process.env.DISCORD_BOT_TOKEN,
							};

							let allSuccess = true;
							for (const action of data.actions) {
								try {
									await executeAutomationAction(
										{
											id: data.sourceId,
											name: data.sourceName || 'Button Action',
											action_type: action.type,
											action_config: action.config || {},
										},
										event
									);
								} catch (err) {
									allSuccess = false;
									log.error(
										`[Button] Action ${action.type} failed:`,
										err.message
									);
								}
							}

							await interaction
								.editReply({
									content: allSuccess
										? '✅ Action completed!'
										: '⚠️ Some actions had errors.',
								})
								.catch(() => {});
						} else {
							await interaction
								.editReply({ content: '✅ Button clicked!' })
								.catch(() => {});
						}
					} else {
						await interaction
							.editReply({ content: '❌ Failed to process button action.' })
							.catch(() => {});
					}
				} catch (err) {
					log.error('[Button] Error handling button click:', err.message);
					await interaction
						.editReply({ content: '❌ An error occurred.' })
						.catch(() => {});
				}
			}
		} else if (interaction.isModalSubmit()) {
			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'MODAL_SUBMIT',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					customId: interaction.customId,
				},
			});
		} else if (
			interaction.isStringSelectMenu() ||
			interaction.isUserSelectMenu() ||
			interaction.isRoleSelectMenu() ||
			interaction.isChannelSelectMenu() ||
			interaction.isMentionableSelectMenu()
		) {
			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'SELECT_MENU_USE',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					customId: interaction.customId,
					values: interaction.values,
				},
			});
		} else if (
			interaction.isUserContextMenuCommand() ||
			interaction.isMessageContextMenuCommand()
		) {
			// For user context menu, targetUser is the right-clicked user
			// For message context menu, targetMessage.author is the message author
			const isUserCommand = interaction.isUserContextMenuCommand();
			const targetUser = isUserCommand
				? interaction.targetUser
				: interaction.targetMessage?.author;

			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'CONTEXT_MENU_USE',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				target_id: targetUser?.id || null,
				target_name: targetUser?.tag || targetUser?.username || null,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					commandName: interaction.commandName,
					targetType: isUserCommand ? 'user' : 'message',
					targetId: interaction.targetId,
				},
			});
		} else if (interaction.isAutocomplete()) {
			await logFn({
				guild_id: interaction.guild.id,
				event_type: 'AUTOCOMPLETE_USE',
				event_category: 'interaction',
				actor_id: interaction.user.id,
				actor_name: interaction.user.tag,
				channel_id: interaction.channel?.id,
				channel_name: interaction.channel?.name,
				details: {
					commandName: interaction.commandName,
					focusedOption: interaction.options.getFocused(true),
				},
			});
		}
	});

	// ===== STICKER EVENTS =====

	client.on(Events.GuildStickerCreate, async (sticker) => {
		await logFn({
			guild_id: sticker.guild.id,
			event_type: 'STICKER_CREATE',
			event_category: 'sticker',
			actor_id: sticker.user?.id,
			actor_name: sticker.user?.tag,
			details: {
				stickerId: sticker.id,
				stickerName: sticker.name,
				description: sticker.description,
				format: sticker.format,
				tags: sticker.tags,
			},
		});
	});

	client.on(Events.GuildStickerDelete, async (sticker) => {
		await logFn({
			guild_id: sticker.guild.id,
			event_type: 'STICKER_DELETE',
			event_category: 'sticker',
			details: {
				stickerId: sticker.id,
				stickerName: sticker.name,
			},
		});
	});

	client.on(Events.GuildStickerUpdate, async (oldSticker, newSticker) => {
		const changes: Record<string, any> = {};
		if (oldSticker.name !== newSticker.name) {
			changes.name = { old: oldSticker.name, new: newSticker.name };
		}
		if (oldSticker.description !== newSticker.description) {
			changes.description = {
				old: oldSticker.description,
				new: newSticker.description,
			};
		}

		if (Object.keys(changes).length > 0) {
			await logFn({
				guild_id: newSticker.guild.id,
				event_type: 'STICKER_UPDATE',
				event_category: 'sticker',
				details: {
					stickerId: newSticker.id,
					stickerName: newSticker.name,
					changes: changes,
				},
			});
		}
	});

	// ===== SCHEDULED EVENT EVENTS =====

	client.on(Events.GuildScheduledEventCreate, async (event) => {
		await logFn({
			guild_id: event.guild.id,
			event_type: 'SCHEDULED_EVENT_CREATE',
			event_category: 'scheduled_event',
			actor_id: event.creatorId,
			actor_name: event.creator?.tag,
			channel_id: event.channelId,
			details: {
				eventId: event.id,
				eventName: event.name,
				description: event.description,
				scheduledStartTime: event.scheduledStartAt?.toISOString(),
				scheduledEndTime: event.scheduledEndAt?.toISOString(),
				status: event.status,
				entityType: event.entityType,
				location: event.entityMetadata?.location,
			},
		});
	});

	client.on(Events.GuildScheduledEventDelete, async (event) => {
		await logFn({
			guild_id: event.guild.id,
			event_type: 'SCHEDULED_EVENT_DELETE',
			event_category: 'scheduled_event',
			details: {
				eventId: event.id,
				eventName: event.name,
			},
		});
	});

	client.on(Events.GuildScheduledEventUpdate, async (oldEvent, newEvent) => {
		const changes: Record<string, any> = {};
		if (oldEvent?.name !== newEvent.name) {
			changes.name = { old: oldEvent?.name, new: newEvent.name };
		}
		if (oldEvent?.status !== newEvent.status) {
			changes.status = { old: oldEvent?.status, new: newEvent.status };
		}
		if (oldEvent?.scheduledStartAt?.getTime() !== newEvent.scheduledStartAt?.getTime()) {
			changes.scheduledStartTime = {
				old: oldEvent?.scheduledStartAt?.toISOString(),
				new: newEvent.scheduledStartAt?.toISOString(),
			};
		}

		await logFn({
			guild_id: newEvent.guild.id,
			event_type: 'SCHEDULED_EVENT_UPDATE',
			event_category: 'scheduled_event',
			details: {
				eventId: newEvent.id,
				eventName: newEvent.name,
				changes: changes,
			},
		});
	});

	client.on(Events.GuildScheduledEventUserAdd, async (event, user) => {
		const userInfo = getUserLogInfo(user);
		await logFn({
			guild_id: event.guild.id,
			event_type: 'SCHEDULED_EVENT_USER_ADD',
			event_category: 'scheduled_event',
			actor_id: user.id,
			actor_name: user.tag,
			actor_is_bot: user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			details: {
				eventId: event.id,
				eventName: event.name,
			},
		});
	});

	client.on(Events.GuildScheduledEventUserRemove, async (event, user) => {
		const userInfo = getUserLogInfo(user);
		await logFn({
			guild_id: event.guild.id,
			event_type: 'SCHEDULED_EVENT_USER_REMOVE',
			event_category: 'scheduled_event',
			actor_id: user.id,
			actor_name: user.tag,
			actor_is_bot: user.bot || false,
			actor_avatar: userInfo.avatar,
			actor_discriminator: userInfo.discriminator,
			details: {
				eventId: event.id,
				eventName: event.name,
			},
		});
	});

	// ===== AUTOMOD EVENTS =====

	client.on(Events.AutoModerationRuleCreate, async (rule) => {
		await logFn({
			guild_id: rule.guild.id,
			event_type: 'AUTOMOD_RULE_CREATE',
			event_category: 'automod',
			actor_id: rule.creatorId,
			details: {
				ruleId: rule.id,
				ruleName: rule.name,
				eventType: rule.eventType,
				triggerType: rule.triggerType,
				enabled: rule.enabled,
			},
		});
	});

	client.on(Events.AutoModerationRuleDelete, async (rule) => {
		await logFn({
			guild_id: rule.guild.id,
			event_type: 'AUTOMOD_RULE_DELETE',
			event_category: 'automod',
			details: {
				ruleId: rule.id,
				ruleName: rule.name,
			},
		});
	});

	client.on(Events.AutoModerationRuleUpdate, async (oldRule, newRule) => {
		const changes: Record<string, any> = {};
		if (oldRule?.name !== newRule.name) {
			changes.name = { old: oldRule?.name, new: newRule.name };
		}
		if (oldRule?.enabled !== newRule.enabled) {
			changes.enabled = { old: oldRule?.enabled, new: newRule.enabled };
		}

		await logFn({
			guild_id: newRule.guild.id,
			event_type: 'AUTOMOD_RULE_UPDATE',
			event_category: 'automod',
			details: {
				ruleId: newRule.id,
				ruleName: newRule.name,
				changes: changes,
			},
		});
	});

	client.on(Events.AutoModerationActionExecution, async (execution) => {
		await logFn({
			guild_id: execution.guild.id,
			event_type: 'AUTOMOD_ACTION_EXECUTE',
			event_category: 'automod',
			target_id: execution.userId,
			channel_id: execution.channelId,
			details: {
				ruleId: execution.ruleId,
				ruleTriggerType: execution.ruleTriggerType,
				action: execution.action,
				matchedKeyword: execution.matchedKeyword,
				matchedContent: execution.matchedContent,
				alertSystemMessageId: execution.alertSystemMessageId,
			},
		});
	});

	// ===== CHANNEL PINS EVENTS =====

	client.on(Events.ChannelPinsUpdate, async (channel, date) => {
		if (!channel.guild) return;

		await logFn({
			guild_id: channel.guild.id,
			event_type: 'CHANNEL_PINS_UPDATE',
			event_category: 'channel',
			channel_id: channel.id,
			channel_name: channel.name,
			details: {
				lastPinAt: date?.toISOString(),
			},
		});
	});

	// ===== ADDITIONAL REACTION EVENTS =====

	client.on(Events.MessageReactionRemoveAll, async (message, _reactions) => {
		if (!message.guild) return;

		await logFn({
			guild_id: message.guild.id,
			event_type: 'REACTION_REMOVE_ALL',
			event_category: 'reaction',
			channel_id: message.channel.id,
			channel_name: message.channel.name,
			details: {
				messageId: message.id,
			},
		});
	});

	client.on(Events.MessageReactionRemoveEmoji, async (reaction) => {
		if (!reaction.message.guild) return;

		await logFn({
			guild_id: reaction.message.guild.id,
			event_type: 'REACTION_REMOVE_EMOJI',
			event_category: 'reaction',
			channel_id: reaction.message.channel.id,
			channel_name: reaction.message.channel.name,
			details: {
				messageId: reaction.message.id,
				emoji: reaction.emoji.name,
				emojiId: reaction.emoji.id,
			},
		});
	});

	// ===== CLIENT EVENTS =====

	client.on(Events.ClientReady, async (c) => {
		log.info(`✅ Discord Gateway Bot is online as ${c.user.tag}`);
		log.info(`📊 Watching ${c.guilds.cache.size} guilds`);

		// The directory is a full snapshot, so a restart repairs anything missed
		// while the gateway was down. Staggered so a bot in many guilds does not
		// post them all in the same tick.
		let channelSyncDelay = 0;
		for (const guild of c.guilds.cache.values()) {
			scheduleGuildChannelSync(guild, 'client_ready', channelSyncDelay);
			channelSyncDelay += 250;
		}

		// Re-seed the "still at the door" set from whatever is already cached.
		// Cache-only and allocation-free of API calls on purpose: this is a hint,
		// and a restart should not silently cost us the next acceptance.
		let seeded = 0;
		for (const guild of c.guilds.cache.values()) {
			for (const member of guild.members.cache.values()) {
				if (member.pending === true) {
					pendingMembers.add(`${guild.id}:${member.user.id}`);
					seeded++;
				}
				if (
					member.partial !== true &&
					member.flags != null &&
					!hasCompletedOnboarding(member)
				) {
					awaitingOnboarding.add(`${guild.id}:${member.user.id}`);
				}
			}
		}
		if (seeded > 0) log.info(`👋 Tracking ${seeded} member(s) still completing screening`);

		// Set bot avatar to the app logo if not already set
		try {
			const __dirname = path.dirname(fileURLToPath(import.meta.url));
			const logoPath = path.resolve(__dirname, '../../../static/favicon-512.png');
			if (fs.existsSync(logoPath)) {
				const logoData = fs.readFileSync(logoPath);
				await c.user.setAvatar(logoData);
				log.info('🖼️ Bot avatar updated to app logo');
			} else {
				log.warn('⚠️ Logo file not found at', logoPath);
			}
		} catch (err) {
			// Ignore if avatar is already set (rate limit) or other non-critical errors
			if (err.code === 50035 || err.status === 429) {
				log.debug('Bot avatar already up to date or rate limited, skipping');
			} else {
				log.warn('⚠️ Failed to set bot avatar:', err.message);
			}
		}

		reconcileVoiceSessionsViaAPI(c, 'client_ready').catch((error) => {
			log.warn('[VoiceSessions] ClientReady reconciliation failed:', error.message);
		});

		startVoiceSessionPolling(c);
		startShiritoriPolling();

		// Start gateway benchmark reporting (every 60 seconds)
		startBenchmarkReporting(c);
	});

	client.on(Events.ShardReady, (shardId, unavailableGuilds) => {
		log.info(
			`[Gateway] Shard ${shardId} ready${unavailableGuilds?.size ? ` with ${unavailableGuilds.size} unavailable guilds` : ''}`
		);
	});

	client.on(Events.ShardResume, (shardId, replayedEvents) => {
		log.info(`[Gateway] Shard ${shardId} resumed (${replayedEvents} replayed events)`);

		reconcileVoiceSessionsViaAPI(client, `shard_resume:${shardId}`).catch((error) => {
			log.warn(`[VoiceSessions] Shard ${shardId} reconciliation failed:`, error.message);
		});
	});

	client.on(Events.ShardDisconnect, (closeEvent, shardId) => {
		log.warn(`[Gateway] Shard ${shardId} disconnected (code ${closeEvent.code})`);
	});

	client.on(Events.ShardReconnecting, (shardId) => {
		log.warn(`[Gateway] Shard ${shardId} reconnecting`);
	});

	client.on(Events.ShardError, (error, shardId) => {
		log.error(`[Gateway] Shard ${shardId} error:`, error);
	});

	client.on(Events.Error, (error) => {
		log.error('Discord client error:', error);
	});

	client.on(Events.Warn, (warning) => {
		log.warn('Discord client warning:', warning);
	});
}

// Benchmark reporting timer state
let benchmarkTimer = null;
let benchmarkConfigPoll = null;
let benchmarkReportRunner = null;
let benchmarkStallStartedAt = null;
let benchmarkRecoveryInFlight = false;
let currentBenchmarkIntervalMs = 60_000;

const BENCHMARK_CONFIG_SYNC_MIN_MS = 300_000;
const BENCHMARK_CONFIG_SYNC_MAX_MS = 1_800_000;
const BENCHMARK_STALL_GRACE_MS = 180_000;
const BENCHMARK_RECOVERY_COOLDOWN_MS = 120_000;
const GATEWAY_SHARD_STATUS_LABELS = [
	'Ready',
	'Connecting',
	'Reconnecting',
	'Idle',
	'Nearly',
	'Disconnected',
	'WaitingForGuilds',
	'Identifying',
	'Resuming',
];
let benchmarkLastRecoveryAt = 0;

function clearBenchmarkTimer() {
	if (benchmarkTimer) {
		clearTimeout(benchmarkTimer);
		benchmarkTimer = null;
	}
}

function clearBenchmarkConfigPoll() {
	if (benchmarkConfigPoll) {
		clearInterval(benchmarkConfigPoll);
		benchmarkConfigPoll = null;
	}
}

function resetBenchmarkWatchdogState() {
	benchmarkStallStartedAt = null;
}

function stopBenchmarkReporting() {
	clearBenchmarkTimer();
	clearBenchmarkConfigPoll();
	benchmarkReportRunner = null;
	resetBenchmarkWatchdogState();
}

function getShardStatusLabel(status) {
	return GATEWAY_SHARD_STATUS_LABELS[status] || String(status);
}

function getGatewayShardSummary(client) {
	const now = Date.now();
	return [...client.ws.shards.values()].map((shard) => ({
		id: shard.id,
		ping: shard.ping,
		status: getShardStatusLabel(shard.status),
		lastPingAgeSeconds:
			shard.lastPingTimestamp > 0 ? Math.floor((now - shard.lastPingTimestamp) / 1000) : null,
	}));
}

function getBenchmarkRecoveryThresholdMs() {
	return Math.max(currentBenchmarkIntervalMs * 3, BENCHMARK_STALL_GRACE_MS);
}

function checkBenchmarkWatchdog(client, { ping, status, uptimeMs }) {
	if (status === 'connected' && ping >= 0) {
		resetBenchmarkWatchdogState();
		return null;
	}

	const now = Date.now();
	if (!benchmarkStallStartedAt) {
		benchmarkStallStartedAt = now;
		log.warn(
			`[BenchmarkWatchdog] Gateway benchmark entered unhealthy state: status=${status}, ping=${ping}, uptime=${Math.floor(uptimeMs / 1000)}s, shards=${client.ws.shards.size}`
		);
		return null;
	}

	const stallDurationMs = now - benchmarkStallStartedAt;
	const recoveryThresholdMs = getBenchmarkRecoveryThresholdMs();
	const recoveryCooldownElapsed = now - benchmarkLastRecoveryAt >= BENCHMARK_RECOVERY_COOLDOWN_MS;

	if (
		!benchmarkRecoveryInFlight &&
		recoveryCooldownElapsed &&
		stallDurationMs >= recoveryThresholdMs
	) {
		return {
			stallDurationMs,
			recoveryThresholdMs,
			shardSummary: getGatewayShardSummary(client),
		};
	}

	return null;
}

async function connectDiscordClient(token) {
	const client = createClient();
	discordClient = client;
	setupEventHandlers(client, logEventViaAPI);
	await client.login(token);
	return client;
}

async function recoverGatewayClient(reason) {
	if (benchmarkRecoveryInFlight) {
		return;
	}

	const token = process.env.DISCORD_BOT_TOKEN;
	if (!token) {
		log.error(
			`[BenchmarkWatchdog] ${reason}. Cannot recover without DISCORD_BOT_TOKEN; exiting.`
		);
		process.exit(1);
	}

	benchmarkRecoveryInFlight = true;
	benchmarkLastRecoveryAt = Date.now();
	stopBenchmarkReporting();
	stopVoiceSessionPolling();
	stopShiritoriPolling();

	const previousClient = discordClient;
	log.error(`[BenchmarkWatchdog] ${reason}. Recycling Discord client.`);

	try {
		if (previousClient) {
			try {
				await previousClient.destroy();
			} catch (error) {
				log.warn(
					'[BenchmarkWatchdog] Failed to destroy stalled Discord client:',
					error.message
				);
			}

			if (discordClient === previousClient) {
				discordClient = null;
			}
		}

		await connectDiscordClient(token);
		log.info('[BenchmarkWatchdog] Discord client recovered after benchmark stall');
	} catch (error) {
		log.error(
			'[BenchmarkWatchdog] Recovery failed; exiting for process manager restart:',
			error
		);
		process.exit(1);
	} finally {
		benchmarkRecoveryInFlight = false;
	}
}

function scheduleNextBenchmark(delayMs = currentBenchmarkIntervalMs) {
	clearBenchmarkTimer();
	if (!benchmarkReportRunner) {
		return;
	}

	benchmarkTimer = setTimeout(() => {
		benchmarkTimer = null;
		const runner = benchmarkReportRunner;
		if (runner) {
			void runner();
		}
	}, delayMs);
}

function updateBenchmarkInterval(intervalSeconds, source, reschedule = false) {
	const parsedIntervalSeconds = Number.parseInt(String(intervalSeconds), 10);
	if (!Number.isFinite(parsedIntervalSeconds) || parsedIntervalSeconds <= 0) {
		return false;
	}

	const newIntervalMs = parsedIntervalSeconds * 1000;
	if (newIntervalMs === currentBenchmarkIntervalMs) {
		return false;
	}

	log.info(
		`[Benchmark] Interval changed via ${source}: ${currentBenchmarkIntervalMs / 1000}s → ${parsedIntervalSeconds}s`
	);
	currentBenchmarkIntervalMs = newIntervalMs;

	if (reschedule) {
		scheduleNextBenchmark();
	}

	return true;
}

/**
 * Start periodic gateway benchmark reporting
 * Captures WebSocket heartbeat latency and connection metrics every N seconds
 * @param {Client} client - The discord.js client
 */
function startBenchmarkReporting(client) {
	// Guard against re-entry on reconnection. ClientReady fires on every
	// reconnect — restarting the timer each time would cancel any pending
	// scheduled report and fire an immediate one while client.ws.ping is
	// still -1 (heartbeat ACK hasn't arrived yet), producing a stream of
	// "Measuring" snapshots with no latency data.  The closure already
	// holds a reference to the same Client object, so property reads
	// (ping, guilds, uptime) naturally reflect the latest connection state.
	if (benchmarkTimer || benchmarkConfigPoll || benchmarkReportRunner) {
		log.debug('[Benchmark] Already running, skipping restart on reconnect');
		return;
	}

	async function reportBenchmark() {
		try {
			// Try aggregate ping first, then check individual shards in case
			// the aggregate is stale after a reconnect.
			let ping = client.ws.ping; // -1 if not yet measured
			if (ping === -1 && client.ws.shards.size > 0) {
				for (const [, shard] of client.ws.shards) {
					if (shard.ping >= 0) {
						ping = shard.ping;
						break;
					}
				}
			}

			const guildCount = client.guilds.cache.size;
			const uptimeMs = client.uptime || 0;
			const gatewayUrl = client.ws.gateway || null;

			// Determine connection status
			let status = 'connected';
			if (ping === -1) status = 'measuring';
			if (!client.ws.shards.size) status = 'disconnected';

			const recoveryState = checkBenchmarkWatchdog(client, { ping, status, uptimeMs });
			if (recoveryState) {
				const stallSeconds = Math.floor(recoveryState.stallDurationMs / 1000);
				log.error(
					`[BenchmarkWatchdog] Gateway benchmark stalled for ${stallSeconds}s (threshold ${Math.floor(recoveryState.recoveryThresholdMs / 1000)}s). Shards: ${safeJsonStringify(recoveryState.shardSummary)}`
				);
				await recoverGatewayClient(
					`Gateway benchmark stalled in status=${status} with ping=${ping}`
				);
				return;
			}

			const payload = {
				heartbeat_latency_ms: ping >= 0 ? ping : null,
				gateway_url: gatewayUrl,
				shard_id: 0,
				guild_count: guildCount,
				uptime_seconds: Math.floor(uptimeMs / 1000),
				status,
				...(await sampleHostStats().catch(() => ({}))),
			};

			const url = `${API_BASE}/api/gateway/benchmark`;
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
				},
				body: JSON.stringify(payload),
			});

			if (!response.ok) {
				log.debug(`[Benchmark] Failed to report: ${response.status}`);
			} else {
				const result = await response.json();
				log.debug(
					`[Benchmark] Reported latency: ${ping}ms, status: ${status}, guilds: ${guildCount}, uptime: ${Math.floor(uptimeMs / 1000)}s`
				);

				if (result.benchmark_interval_seconds) {
					updateBenchmarkInterval(
						result.benchmark_interval_seconds,
						'benchmark POST response'
					);
				}
			}
		} catch (error) {
			log.debug(`[Benchmark] Report error: ${error.message}`);
		} finally {
			if (!benchmarkRecoveryInFlight && client === discordClient) {
				scheduleNextBenchmark();
			}
		}
	}

	benchmarkReportRunner = reportBenchmark;

	async function syncBenchmarkInterval() {
		try {
			const response = await fetch(`${API_BASE}/api/gateway/benchmark`, {
				headers: {
					Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
				},
			});

			if (!response.ok) {
				log.debug(`[Benchmark] Config sync failed: ${response.status}`);
				return;
			}

			const result = await response.json();
			if (result.benchmark_interval_seconds) {
				updateBenchmarkInterval(result.benchmark_interval_seconds, 'config sync', true);
			}
		} catch (error) {
			log.debug(`[Benchmark] Config sync error: ${error.message}`);
		}
	}

	// The benchmark POST response already carries the current interval, so this
	// poll only exists to notice a config change sooner than the next report.
	// At the default 60s report cadence a 30s poll was pure duplication; pace it
	// off the live interval instead and clamp it to a sane range.
	function scheduleBenchmarkConfigSync() {
		const delay = Math.min(
			Math.max(currentBenchmarkIntervalMs, BENCHMARK_CONFIG_SYNC_MIN_MS),
			BENCHMARK_CONFIG_SYNC_MAX_MS
		);

		benchmarkConfigPoll = setTimeout(() => {
			void syncBenchmarkInterval().finally(scheduleBenchmarkConfigSync);
		}, delay);
	}

	scheduleBenchmarkConfigSync();

	// Delay the first report by 45s so the first heartbeat cycle (~41s)
	// can complete and client.ws.ping has a real value instead of -1.
	scheduleNextBenchmark(45_000);
	log.info(
		`📡 Gateway benchmark reporting started (${currentBenchmarkIntervalMs / 1000}s interval via ${API_BASE})`
	);
}

/**
 * Start the gateway bot
 */
async function startBot() {
	const token = process.env.DISCORD_BOT_TOKEN;

	if (!token) {
		log.error('❌ DISCORD_BOT_TOKEN environment variable is required');
		process.exit(1);
	}

	startGatewayLogStreaming();

	log.info('🚀 Starting Discord Gateway Bot...');
	log.info('🤖 Automation engine enabled');

	try {
		await connectDiscordClient(token);
	} catch (error) {
		log.error('❌ Failed to login:', error);
		process.exit(1);
	}
}

// Graceful shutdown for PM2 / process managers
function gracefulShutdown(signal) {
	log.info(`\n🛑 Received ${signal}, shutting down gracefully...`);
	clearGatewayLogFlushTimer();
	stopBenchmarkReporting();
	stopVoiceSessionPolling();
	stopShiritoriPolling();
	if (gatewayLogConfigPoll) clearInterval(gatewayLogConfigPoll);
	if (httpServer) httpServer.close();
	if (discordClient) {
		discordClient.destroy();
		log.info('✅ Discord client destroyed');
	}
	process.exit(0);
}

// This file is the PM2 entrypoint AND the module tests import for
// createClient / setupEventHandlers. Importing it must not start a bot, bind a
// port, or install fatal process handlers. Under vitest it did all three, and
// the handlers below then tore the worker down: startBot() finds no
// DISCORD_BOT_TOKEN and calls process.exit(1), vitest's patched exit throws,
// the rejection hits the unhandledRejection handler, which exits again — the
// run failed as "Worker exited unexpectedly" with no test to blame it on.
const IS_ENTRYPOINT = !process.env.VITEST;

if (IS_ENTRYPOINT) {
	process.on('SIGINT', () => gracefulShutdown('SIGINT'));
	process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

	// An unhandled rejection or uncaught exception already terminates this
	// process; what was missing was any record of WHY. PM2 would restart the
	// gateway (up to max_restarts) and the operator saw a bounce with no cause.
	// These handlers do not change that outcome — they log first, then exit
	// non-zero exactly as before, so PM2's restart policy still applies.
	process.on('unhandledRejection', (reason: any) => {
		log.error(
			'💥 Unhandled promise rejection — gateway is exiting:',
			reason?.stack || reason?.message || reason
		);
		process.exit(1);
	});

	process.on('uncaughtException', (error: any) => {
		log.error(
			'💥 Uncaught exception — gateway is exiting:',
			error?.stack || error?.message || error
		);
		process.exit(1);
	});
}

/**
 * Lightweight HTTP server that proxies POST /deploy to the internal
 * deploy-webhook listener on port 9090, and forwards all other requests
 * to the Cloudflare Pages origin (SvelteKit app) so the tunnel can serve
 * both deploy webhooks and API routes via a single hostname.
 */
const DEPLOY_PROXY_PORT = parseInt(process.env.GATEWAY_HTTP_PORT || '4269', 10);
const DEPLOY_TARGET = `http://127.0.0.1:${process.env.DEPLOY_WEBHOOK_PORT || '9090'}`;
const PAGES_ORIGIN = process.env.PAGES_ORIGIN || process.env.CF_PAGES_URL || '';
let httpServer;

function startHttpProxy() {
	httpServer = http.createServer(async (req, res) => {
		const url = new URL(req.url, `http://localhost:${DEPLOY_PROXY_PORT}`);

		const liveUpdatesMatch = url.pathname.match(
			/^\/api\/admin\/(\d{17,20})\/live-updates\/stream$/
		);
		if (req.method === 'GET' && liveUpdatesMatch) {
			const guildId = liveUpdatesMatch[1];
			const userId = url.searchParams.get('user') || '';
			const expiresAt = url.searchParams.get('exp') || '';
			const signature = url.searchParams.get('sig') || '';
			const secret = getLiveUpdateSecret();

			const authorized = await verifyLiveUpdateAccess(
				guildId,
				userId,
				expiresAt,
				signature,
				secret
			);
			if (!authorized) {
				res.writeHead(401, { 'Content-Type': 'text/plain' });
				res.end('Unauthorized');
				return;
			}

			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache, no-transform',
				Connection: 'keep-alive',
				'X-Accel-Buffering': 'no',
			});
			res.write(': connected\n\n');

			registerLiveUpdateClient(guildId, res);

			const guild = discordClient?.guilds?.cache?.get(guildId);
			writeSseEvent(res, 'voice_snapshot', {
				type: 'voice_snapshot',
				guildId,
				reason: 'initial_connect',
				data: guild
					? buildGuildLiveVoiceSnapshot(guild)
					: buildLiveVoiceSnapshot([], new Date().toISOString()),
			});

			const heartbeat = setInterval(() => {
				try {
					res.write(': heartbeat\n\n');
				} catch {
					clearInterval(heartbeat);
					unregisterLiveUpdateClient(guildId, res);
				}
			}, 30000);

			req.on('close', () => {
				clearInterval(heartbeat);
				unregisterLiveUpdateClient(guildId, res);
			});
			return;
		}

		if (url.pathname === '/deploy' && req.method === 'POST') {
			const proxyReq = http.request(
				DEPLOY_TARGET,
				{ method: 'POST', headers: req.headers },
				(proxyRes) => {
					res.writeHead(proxyRes.statusCode, proxyRes.headers);
					proxyRes.pipe(res);
				}
			);
			proxyReq.on('error', () => {
				res.writeHead(503, { 'Content-Type': 'text/plain' });
				res.end('Deploy service unavailable');
			});
			req.pipe(proxyReq);
			return;
		}

		// Health check
		if (req.method === 'GET' && url.pathname === '/') {
			res.writeHead(200, { 'Content-Type': 'text/plain' });
			res.end('ok');
			return;
		}

		// Forward all other requests to the Cloudflare Pages origin
		if (PAGES_ORIGIN) {
			try {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const body = Buffer.concat(chunks);

				const targetUrl = `${PAGES_ORIGIN}${req.url}`;
				const forwardHeaders = { ...req.headers };
				delete forwardHeaders.host; // let fetch set the correct Host

				const pagesRes = await fetch(targetUrl, {
					method: req.method,
					headers: forwardHeaders as Record<string, string>,
					body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
				});

				const responseHeaders = {};
				pagesRes.headers.forEach((value, key) => {
					responseHeaders[key] = value;
				});
				// Remove transfer-encoding since we'll send the full body
				delete responseHeaders['transfer-encoding'];

				const responseBody = Buffer.from(await pagesRes.arrayBuffer());
				responseHeaders['content-length'] = String(responseBody.length);

				res.writeHead(pagesRes.status, responseHeaders);
				res.end(responseBody);
			} catch (err) {
				log.debug(`[HTTP Proxy] Pages forward error: ${err.message}`);
				res.writeHead(502, { 'Content-Type': 'text/plain' });
				res.end('Pages origin unavailable');
			}
			return;
		}

		res.writeHead(404);
		res.end();
	});

	httpServer.listen(DEPLOY_PROXY_PORT, () => {
		log.info(
			`🔗 HTTP proxy listening on port ${DEPLOY_PROXY_PORT} (POST /deploy → ${DEPLOY_TARGET})`
		);
		if (PAGES_ORIGIN) {
			log.info(`🔗 Forwarding other routes to ${PAGES_ORIGIN}`);
		}
	});
}

// Start the bot when this file is the gateway process, never on import.
if (IS_ENTRYPOINT) {
	startBot();
	startHttpProxy();
}

export { createClient, setupEventHandlers };
