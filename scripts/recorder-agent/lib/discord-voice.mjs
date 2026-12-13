import { EventEmitter } from 'node:events';
import { AgentError, EXIT } from './errors.mjs';

/**
 * The Discord side of recording, behind the VoiceSource interface (see session.mjs).
 *
 * It joins muted (the bot's nickname is never touched), receives Opus packets that are
 * already decrypted, including Discord's end-to-end (DAVE) layer, and emits them. It only
 * subscribes to a user's audio when the recorder asks, so a person who is not on the
 * cleared roster is never listened to.
 *
 * Packages: discord.js 14, @discordjs/voice 0.19, @snazzah/davey (DAVE), libsodium-wrappers
 * and opusscript. `deps` lets tests pass fakes.
 */
export class DiscordVoiceSource extends EventEmitter {
	/**
	 * @param {{
	 *   botToken: string,
	 *   guildId: string,
	 *   log?: import('./log.mjs').Logger,
	 *   deps?: { discord: any, voice: any },
	 *   rejoinAttempts?: number,
	 *   readyTimeoutMs?: number,
	 * }} options
	 */
	constructor(options) {
		super();
		this.botToken = options.botToken;
		this.guildId = options.guildId;
		this.log = options.log;
		this.deps = options.deps;
		this.rejoinAttempts = options.rejoinAttempts ?? 3;
		this.readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
		/** @type {any} */ this.client = null;
		/** @type {any} */ this.connection = null;
		/** @type {any} */ this.channel = null;
		/** @type {Map<string, any>} */
		this.subs = new Map();
		this.stopping = false;
	}

	async loadDeps() {
		if (this.deps) return this.deps;
		try {
			const [discord, voice] = await Promise.all([
				import('discord.js'),
				import('@discordjs/voice'),
			]);
			this.deps = { discord, voice };
			return this.deps;
		} catch (err) {
			throw new AgentError(
				`Discord libraries are missing: ${err instanceof Error ? err.message : err}`,
				{
					code: EXIT.MISSING_DEPENDENCY,
					hint: 'Run `npm install` in the recorder-agent folder (discord.js, @discordjs/voice, @snazzah/davey, libsodium-wrappers, opusscript).',
				}
			);
		}
	}

	/** @param {string} channelId */
	async start(channelId) {
		const { discord, voice } = await this.loadDeps();
		const { Client, GatewayIntentBits, PermissionFlagsBits } = discord;
		const { joinVoiceChannel, entersState, VoiceConnectionStatus, getVoiceConnection } = voice;
		this.client = new Client({
			intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
		});
		this.client.on('error', (/** @type {Error} */ e) =>
			this.log?.warn(`Discord client error: ${e.message}`)
		);
		try {
			await this.client.login(this.botToken);
		} catch (err) {
			throw new AgentError(
				`Discord rejected the bot login: ${err instanceof Error ? err.message : err}`,
				{
					code: EXIT.DISCORD,
					hint: 'Check the bot token in the environment variable named by bot_token_env, and that you reset it if it ever leaked.',
				}
			);
		}
		await this.waitReady();
		let guild;
		try {
			guild = await this.client.guilds.fetch(this.guildId);
		} catch {
			throw new AgentError(`The bot is not in server ${this.guildId}.`, {
				code: EXIT.DISCORD,
				hint: 'Invite your bot to the server with the OAuth2 URL from the Discord developer portal (see the README).',
			});
		}
		const channel = await guild.channels.fetch(channelId).catch(() => null);
		if (!channel || !channel.isVoiceBased?.()) {
			throw new AgentError(`Channel ${channelId} is not a voice channel the bot can see.`, {
				code: EXIT.DISCORD,
				hint: 'Check the channel id, and that the bot role has View Channel on it.',
			});
		}
		const me = guild.members.me ?? (await guild.members.fetchMe());
		const perms = channel.permissionsFor(me);
		const missing = ['ViewChannel', 'Connect'].filter(
			(p) => !perms?.has(PermissionFlagsBits[p])
		);
		if (missing.length) {
			throw new AgentError(
				`The bot lacks permission in this channel: ${missing.join(', ')}.`,
				{
					code: EXIT.DISCORD,
					hint: 'Give the bot role View Channel and Connect on the voice channel (or its category).',
				}
			);
		}
		this.channel = channel;
		// A bot that crashed earlier may still be in the channel: drop any connection we hold, then join again.
		getVoiceConnection(this.guildId)?.destroy();
		await this.join(guild, channelId);
		this.client.on('voiceStateUpdate', () => this.emitMembers());
		this.emitMembers();
		this.attachSpeaking();
		this.connection.on(
			VoiceConnectionStatus.Disconnected,
			() => void this.recover(guild, channelId)
		);
	}

	async waitReady() {
		const deadline = Date.now() + this.readyTimeoutMs;
		while (!this.client.isReady()) {
			if (Date.now() > deadline) {
				throw new AgentError('Discord did not become ready in time.', {
					code: EXIT.DISCORD,
					hint: 'Check your network connection.',
				});
			}
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	/** @param {any} guild @param {string} channelId */
	async join(guild, channelId) {
		const { joinVoiceChannel, entersState, VoiceConnectionStatus } = this.deps.voice;
		this.connection = joinVoiceChannel({
			channelId,
			guildId: this.guildId,
			adapterCreator: guild.voiceAdapterCreator,
			selfDeaf: false, // it must hear
			selfMute: true, // it never speaks
			daveEncryption: true,
		});
		try {
			await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
		} catch {
			this.connection.destroy();
			throw new AgentError('Could not connect to the voice channel in 30 seconds.', {
				code: EXIT.DISCORD,
				hint: 'Check the bot has Connect permission, the channel is not full, and outbound UDP is allowed.',
			});
		}
	}

	/** Reconnect after a drop, a few times, then give up loudly. @param {any} guild @param {string} channelId */
	async recover(guild, channelId) {
		if (this.stopping) return;
		const { entersState, VoiceConnectionStatus } = this.deps.voice;
		try {
			await Promise.race([
				entersState(this.connection, VoiceConnectionStatus.Signalling, 5000),
				entersState(this.connection, VoiceConnectionStatus.Connecting, 5000),
			]);
			return; // Discord is moving the bot (a channel move or a region change)
		} catch {
			// not recovering by itself
		}
		for (let attempt = 1; attempt <= this.rejoinAttempts && !this.stopping; attempt++) {
			this.log?.warn(`Voice connection lost, rejoining (${attempt}/${this.rejoinAttempts}).`);
			try {
				this.connection.destroy();
				await this.join(guild, channelId);
				this.attachSpeaking();
				this.connection.on(
					this.deps.voice.VoiceConnectionStatus.Disconnected,
					() => void this.recover(guild, channelId)
				);
				// Subscriptions died with the old connection; the next speaking event resubscribes.
				this.subs.clear();
				return;
			} catch {
				await new Promise((r) => setTimeout(r, 2000 * attempt));
			}
		}
		this.emit('error', new Error('Lost the voice connection and could not rejoin.'));
	}

	/** Announce who starts talking. Nothing is recorded until the recorder subscribes. */
	attachSpeaking() {
		this.connection.receiver.speaking.on('start', (/** @type {string} */ userId) => {
			if (userId === this.client.user?.id) return;
			if (this.client.users.cache.get(userId)?.bot) return;
			this.emit('speaker', { userId });
		});
	}

	emitMembers() {
		const members = this.channel?.members;
		if (!members) return;
		const count = members.filter((/** @type {any} */ m) => !m.user.bot).size;
		this.emit('members', { count });
	}

	/** @param {string} userId */
	subscribe(userId) {
		if (this.subs.has(userId) || !this.connection) return;
		const { EndBehaviorType } = this.deps.voice;
		const stream = this.connection.receiver.subscribe(userId, {
			end: { behavior: EndBehaviorType.AfterSilence, duration: 1500 },
		});
		this.subs.set(userId, stream);
		stream.on('data', (/** @type {Buffer} */ packet) =>
			this.emit('packet', { userId, packet, at: Date.now() })
		);
		const done = () => {
			if (this.subs.get(userId) === stream) this.subs.delete(userId);
		};
		stream.on('end', done);
		stream.on('close', done);
		stream.on('error', (/** @type {Error} */ e) => {
			this.log?.debug(`Audio stream for ${userId} ended: ${e.message}`);
			done();
		});
	}

	/** @param {string} userId */
	unsubscribe(userId) {
		const stream = this.subs.get(userId);
		this.subs.delete(userId);
		stream?.destroy();
	}

	async stop() {
		this.stopping = true;
		for (const id of [...this.subs.keys()]) this.unsubscribe(id);
		try {
			this.connection?.destroy();
		} catch {
			// already gone
		}
		await this.client?.destroy();
	}
}
