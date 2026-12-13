import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { TrackWriter } from './track.mjs';

/**
 * The seam between the recorder and Discord. The real implementation is in
 * discord-voice.mjs; tests use a fake. A voice source is an EventEmitter that emits:
 *   'speaker' { userId }                 someone started talking (nothing is recorded yet)
 *   'packet'  { userId, packet, at }     one Opus packet, only for subscribed users; `at` is epoch ms
 *   'members' { count }                  people (not bots) now in the channel
 *   'error'   Error                      a fatal problem
 * and has start(channelId), stop(), subscribe(userId), unsubscribe(userId).
 *
 * @typedef {import('node:events').EventEmitter & {
 *   start(channelId: string): Promise<void>,
 *   stop(): Promise<void>,
 *   subscribe(userId: string): void,
 *   unsubscribe(userId: string): void,
 * }} VoiceSource
 *
 * @typedef {{ user_id: string, name: string, avatar_url?: string | null }} RosterUser
 * @typedef {() => Promise<{ users: RosterUser[], release_version_ids?: string[] }>} RosterProvider
 */

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Do not hit the server more than this often when strangers keep talking. */
const UNKNOWN_SPEAKER_REFETCH_MS = 2000;
const MANIFEST_SAVE_EVERY_MS = 30_000;

export const MANIFEST_FILE = 'manifest.json';

/** @param {string} dir */
export function readManifest(dir) {
	return JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
}

/**
 * Where a speaker's audio lives. The enhanced track when there is one, else the raw one.
 * @param {string} dir session directory
 * @param {{ track: string, track_enhanced?: string | null }} speaker
 * @param {{ raw?: boolean }} [opts] raw: always the unprocessed Ogg Opus track
 */
export function trackPath(dir, speaker, { raw = false } = {}) {
	if (!raw && speaker.track_enhanced) {
		const enhanced = path.join(dir, speaker.track_enhanced);
		if (fs.existsSync(enhanced)) return enhanced;
	}
	return path.join(dir, speaker.track);
}

/**
 * @param {string} dir
 * @param {unknown} manifest
 */
export function writeManifest(dir, manifest) {
	const file = path.join(dir, MANIFEST_FILE);
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(manifest, null, '\t') + '\n');
	fs.renameSync(`${file}.tmp`, file);
}

/**
 * Records one voice session: gates speakers on the cleared roster, writes one track per
 * speaker, keeps the manifest, and reports events to the server.
 */
export class SessionRecorder extends EventEmitter {
	/**
	 * @param {{
	 *   sessionId: string,
	 *   guildId: string,
	 *   channelId: string,
	 *   title?: string,
	 *   dir: string,
	 *   voice: VoiceSource,
	 *   client: Pick<import('./client.mjs').ServerClient, 'queueEvent' | 'flush'>,
	 *   getRoster: RosterProvider,
	 *   log?: import('./log.mjs').Logger,
	 *   now?: () => number,
	 *   rosterRefreshMs?: number,
	 *   tickMs?: number,
	 *   emptyStopMs?: number,
	 * }} options
	 */
	constructor(options) {
		super();
		this.o = options;
		this.sessionId = options.sessionId;
		this.dir = options.dir;
		this.voice = options.voice;
		this.client = options.client;
		this.log = options.log;
		this.now = options.now ?? Date.now;
		/** @type {Map<string, RosterUser>} */
		this.roster = new Map();
		this.rosterFetchedAt = 0;
		this.rosterEverLoaded = false;
		/** @type {Map<string, { track: TrackWriter, user: RosterUser }>} */
		this.speakers = new Map();
		/** @type {Map<string, string>} */
		this.skipped = new Map();
		/** @type {Map<string, Promise<void>>} */
		this.checking = new Map();
		/** @type {Set<string>} */
		this.releaseVersionIds = new Set();
		this.startedAtMs = 0;
		this.startedAt = '';
		this.endedAtMs = 0;
		this.running = false;
		this.stopping = /** @type {Promise<any> | null} */ (null);
		this.emptySince = /** @type {number | null} */ (null);
		this.lastSave = 0;
		/** @type {NodeJS.Timeout[]} */
		this.timers = [];
		this.onSpeaker = (/** @type {{ userId: string }} */ e) => void this.handleSpeaker(e.userId);
		this.onPacket = (/** @type {{ userId: string, packet: Buffer, at: number }} */ e) =>
			this.handlePacket(e);
		this.onMembers = (/** @type {{ count: number }} */ e) => this.handleMembers(e.count);
		this.onError = (/** @type {Error} */ err) => {
			this.report('error', { detail: err.message });
			this.log?.error(`Voice error: ${err.message}`);
			this.emit('voice_error', err);
		};
	}

	/** @param {string} type @param {{ user_id?: string, detail?: string }} [extra] */
	report(type, extra = {}) {
		this.client.queueEvent(this.sessionId, { type, ...extra });
	}

	async start() {
		fs.mkdirSync(path.join(this.dir, 'tracks'), { recursive: true });
		this.startedAtMs = this.now();
		this.startedAt = new Date(this.startedAtMs).toISOString();
		this.running = true;
		await this.refreshRoster();
		this.voice.on('speaker', this.onSpeaker);
		this.voice.on('packet', this.onPacket);
		this.voice.on('members', this.onMembers);
		this.voice.on('error', this.onError);
		try {
			await this.voice.start(this.o.channelId);
		} catch (err) {
			this.running = false;
			this.detach();
			this.report('error', { detail: `Could not join the voice channel: ${errText(err)}` });
			await this.client.flush();
			throw err;
		}
		this.report('agent_joined');
		this.report('recording_started');
		this.saveManifest();
		const tickMs = this.o.tickMs ?? 1000;
		if (tickMs > 0) this.timers.push(setInterval(() => this.tick(), tickMs));
		const rosterMs = this.o.rosterRefreshMs ?? 10_000;
		if (rosterMs > 0) {
			this.timers.push(setInterval(() => void this.refreshRoster(), rosterMs));
		}
		this.log?.info(`Recording session ${this.sessionId} in channel ${this.o.channelId}`);
	}

	detach() {
		this.voice.off('speaker', this.onSpeaker);
		this.voice.off('packet', this.onPacket);
		this.voice.off('members', this.onMembers);
		this.voice.off('error', this.onError);
	}

	/** Milliseconds since the session started. */
	elapsed() {
		return this.now() - this.startedAtMs;
	}

	/** Keep every track on the timeline, save the manifest now and then, stop if the room is empty. */
	tick() {
		if (!this.running) return;
		const t = this.elapsed();
		for (const { track } of this.speakers.values()) track.fillTo(t);
		if (this.now() - this.lastSave >= MANIFEST_SAVE_EVERY_MS) this.saveManifest();
		const emptyStopMs = this.o.emptyStopMs ?? 10 * 60_000;
		if (this.emptySince !== null && this.now() - this.emptySince >= emptyStopMs) {
			this.log?.info('The channel has been empty for too long, stopping.');
			void this.stop('channel_empty');
		}
	}

	/** @param {number} count */
	handleMembers(count) {
		if (count === 0) this.emptySince ??= this.now();
		else this.emptySince = null;
	}

	async refreshRoster() {
		try {
			const res = await this.o.getRoster();
			const next = new Map();
			for (const u of res.users ?? []) if (u?.user_id) next.set(String(u.user_id), u);
			this.roster = next;
			this.rosterFetchedAt = this.now();
			this.rosterEverLoaded = true;
			for (const id of res.release_version_ids ?? []) this.releaseVersionIds.add(id);
			for (const [id, entry] of [...this.speakers]) {
				const current = next.get(id);
				if (current) entry.user = { ...entry.user, ...current };
				else this.revoke(id);
			}
		} catch (err) {
			this.log?.warn(`Roster refresh failed, keeping the last one: ${errText(err)}`);
		}
	}

	/**
	 * A speaker lost their valid signature mid-session: stop recording and drop their audio.
	 * @param {string} userId
	 */
	revoke(userId) {
		const entry = this.speakers.get(userId);
		if (!entry) return;
		this.voice.unsubscribe(userId);
		entry.track.close(this.elapsed());
		fs.rmSync(entry.track.path, { force: true });
		this.speakers.delete(userId);
		this.skipped.set(userId, 'signature_no_longer_valid');
		this.report('speaker_skipped', {
			user_id: userId,
			detail: 'Signature no longer valid; recording stopped and the track was deleted.',
		});
		this.log?.warn(`Speaker ${userId} is no longer on the roster; their track was deleted.`);
	}

	/** @param {string} userId */
	async handleSpeaker(userId) {
		if (!this.running) return;
		if (this.speakers.has(userId)) {
			this.voice.subscribe(userId);
			return;
		}
		if (this.roster.has(userId)) {
			this.beginSpeaker(userId);
			return;
		}
		if (this.checking.has(userId)) return;
		const check = (async () => {
			// An unknown speaker may have signed since the last fetch.
			if (this.now() - this.rosterFetchedAt >= UNKNOWN_SPEAKER_REFETCH_MS) {
				await this.refreshRoster();
			}
			if (!this.running) return;
			if (this.roster.has(userId)) this.beginSpeaker(userId);
			else this.skip(userId);
		})().finally(() => this.checking.delete(userId));
		this.checking.set(userId, check);
		await check;
	}

	/** @param {string} userId */
	skip(userId) {
		if (this.skipped.has(userId)) return;
		const reason = this.rosterEverLoaded ? 'not_on_cleared_roster' : 'roster_unavailable';
		this.skipped.set(userId, reason);
		this.report('speaker_skipped', {
			user_id: userId,
			detail:
				reason === 'roster_unavailable'
					? 'The roster could not be fetched, so consent could not be checked.'
					: 'No valid release signature; the audio is not recorded.',
		});
		this.emit('skipped', userId, reason);
		this.log?.info(`Not recording speaker ${userId}: ${reason}`);
	}

	/** @param {string} userId */
	beginSpeaker(userId) {
		const user = /** @type {RosterUser} */ (this.roster.get(userId));
		if (!SAFE_ID.test(userId)) {
			this.skipped.set(userId, 'invalid_user_id');
			this.report('speaker_skipped', {
				user_id: userId,
				detail: 'The roster held an unusable user id.',
			});
			return;
		}
		this.skipped.delete(userId);
		const track = new TrackWriter(path.join(this.dir, 'tracks', `${userId}.ogg`));
		track.fillTo(this.elapsed());
		this.speakers.set(userId, { track, user });
		this.report('speaker_started', { user_id: userId });
		this.voice.subscribe(userId);
		this.emit('speaker_started', userId);
	}

	/** @param {{ userId: string, packet: Buffer, at: number }} e */
	handlePacket({ userId, packet, at }) {
		// Second line of defence: a packet for someone who is not cleared is dropped here
		// even if a voice source delivers it.
		const entry = this.speakers.get(userId);
		if (!entry || !this.running) return;
		entry.track.push(packet, at - this.startedAtMs);
	}

	manifest() {
		const speakers = [...this.speakers].map(([id, { track, user }]) => ({
			user_id: id,
			name: user.name,
			avatar_url: user.avatar_url ?? null,
			track: `tracks/${id}.ogg`,
			intervals: track.intervals.list(),
			skipped: false,
		}));
		return {
			session_id: this.sessionId,
			guild_id: this.o.guildId,
			channel_id: this.o.channelId,
			title: this.o.title ?? 'Recording',
			started_at: this.startedAt,
			ended_at: this.endedAtMs ? new Date(this.endedAtMs).toISOString() : null,
			duration_ms: this.endedAtMs ? this.endedAtMs - this.startedAtMs : this.elapsed(),
			speakers,
			skipped: [...this.skipped].map(([user_id, reason]) => ({ user_id, reason })),
			consent: {
				release_version_ids: [...this.releaseVersionIds],
				cleared_user_ids: speakers.map((s) => s.user_id),
				roster_fetched_at: this.rosterFetchedAt
					? new Date(this.rosterFetchedAt).toISOString()
					: null,
			},
		};
	}

	saveManifest() {
		this.lastSave = this.now();
		writeManifest(this.dir, this.manifest());
	}

	/**
	 * Stop recording, finalize the tracks and the manifest, report, flush.
	 * @param {string} [reason]
	 */
	stop(reason = 'stop_job') {
		this.stopping ??= this.doStop(reason);
		return this.stopping;
	}

	/** @param {string} reason */
	async doStop(reason) {
		if (!this.running) return this.manifest();
		this.running = false;
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		this.detach();
		this.endedAtMs = this.now();
		try {
			await this.voice.stop();
		} catch (err) {
			this.log?.warn(`Leaving the voice channel failed: ${errText(err)}`);
		}
		const duration = this.endedAtMs - this.startedAtMs;
		for (const { track } of this.speakers.values()) track.close(duration);
		const manifest = this.manifest();
		writeManifest(this.dir, manifest);
		this.report('recording_stopped', { detail: reason });
		this.report('agent_left');
		await this.client.flush();
		this.log?.info(
			`Stopped (${reason}): ${manifest.speakers.length} speaker(s), ${Math.round(duration / 1000)} s.`
		);
		this.emit('stopped', manifest, reason);
		return manifest;
	}
}

/** @param {unknown} err */
function errText(err) {
	return err instanceof Error ? err.message : String(err);
}
