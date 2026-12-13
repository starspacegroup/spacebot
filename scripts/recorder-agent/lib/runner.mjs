import path from 'node:path';
import { SessionRecorder } from './session.mjs';
import { runPipeline, cleanupOldSessions } from './pipeline.mjs';
import { errMessage } from './client.mjs';
import { YoutubeUploader } from './youtube-runner.mjs';

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SNOWFLAKE = /^[0-9]{5,25}$/;

/**
 * The daemon: polls the server (which doubles as the heartbeat), starts and stops
 * recordings, and runs the pipeline after each one. Polls every 5 s while recording and
 * every 15 s when idle.
 */
export class AgentRunner {
	/**
	 * @param {{
	 *   config: import('./config.mjs').AgentConfig,
	 *   client: import('./client.mjs').ServerClient,
	 *   voiceFactory: (opts: { guildId: string, channelId: string }) => import('./session.mjs').VoiceSource,
	 *   log: import('./log.mjs').Logger,
	 *   pipeline?: typeof runPipeline,
	 *   recorderOptions?: Record<string, unknown>,
	 *   busyPollMs?: number,
	 *   idlePollMs?: number,
	 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
	 * }} options
	 */
	constructor(options) {
		this.config = options.config;
		this.client = options.client;
		this.voiceFactory = options.voiceFactory;
		this.log = options.log;
		this.pipeline = options.pipeline ?? runPipeline;
		this.recorderOptions = options.recorderOptions ?? {};
		this.busyPollMs = options.busyPollMs ?? 5000;
		this.idlePollMs = options.idlePollMs ?? 15_000;
		this.sleep = options.sleep ?? sleepAbortable;
		/** @type {Map<string, { recorder: SessionRecorder, dir: string, startJob: any, stopJob: any, settings: any, done: Promise<void> | null }>} */
		this.sessions = new Map();
		/** @type {Set<string>} */
		this.seenJobs = new Set();
		/** @type {Set<Promise<unknown>>} */
		this.background = new Set();
		this.polls = 0;
		// Approved YouTube uploads run beside the recordings, on the owner's machine.
		this.uploader =
			options.uploader ??
			(this.config.youtube?.enabled !== false && typeof this.client.request === 'function'
				? new YoutubeUploader({ client: this.client, config: this.config, log: this.log })
				: null);
	}

	get recording() {
		return [...this.sessions.values()].some((s) => s.recorder.running);
	}

	/** One heartbeat: fetch jobs, act on them, flush queued reports. */
	async pollOnce() {
		this.polls++;
		try {
			const res = await this.client.poll();
			for (const job of res.jobs ?? []) await this.handleJob(job);
		} catch (err) {
			this.log.warn(`Poll failed (will retry): ${errMessage(err)}`);
		}
		await this.client.flush().catch(() => {});
		// One upload pass at a time, in the background: a long upload never delays a heartbeat. Not
		// awaited at shutdown: an interrupted upload resumes from its saved address on the next run.
		if (this.uploader && !this.uploader.busy) void this.uploader.tick();
	}

	/** @param {AbortSignal} signal */
	async run(signal) {
		this.log.info('Agent running. Waiting for jobs.');
		while (!signal.aborted) {
			await this.pollOnce();
			await this.sleep(this.recording ? this.busyPollMs : this.idlePollMs, signal);
		}
		await this.shutdown();
	}

	/** Stop every recording cleanly and wait for the pipelines. */
	async shutdown() {
		for (const { recorder } of this.sessions.values()) {
			if (recorder.running) await recorder.stop('agent_shutdown');
		}
		await Promise.allSettled([...this.background]);
		await this.client.flush().catch(() => {});
	}

	/** @param {any} job */
	async handleJob(job) {
		if (!job?.id || this.seenJobs.has(`${job.id}:${job.type}`)) return;
		this.seenJobs.add(`${job.id}:${job.type}`);
		try {
			if (job.type === 'start') await this.startJob(job);
			else if (job.type === 'stop') await this.stopJob(job);
			else this.client.queueStatus(job.id, 'failed', `Unknown job type "${job.type}".`);
		} catch (err) {
			const detail = this.log.redact(errMessage(err));
			this.log.error(`Job ${job.id} failed: ${detail}`);
			this.client.queueStatus(job.id, 'failed', detail);
		}
	}

	/** @param {any} job */
	async startJob(job) {
		const sid = String(job.session_id ?? '');
		if (
			!SAFE_SESSION_ID.test(sid) ||
			!SAFE_SNOWFLAKE.test(String(job.guild_id)) ||
			!SAFE_SNOWFLAKE.test(String(job.channel_id))
		) {
			this.client.queueStatus(
				job.id,
				'failed',
				'The job has an invalid session, guild or channel id.'
			);
			return;
		}
		if (this.sessions.has(sid)) {
			this.client.queueStatus(job.id, 'running', 'Already recording this session.');
			return;
		}
		const dir = path.join(this.config.output_dir, `session-${sid}`);
		const voice = this.voiceFactory({
			guildId: String(job.guild_id),
			channelId: String(job.channel_id),
		});
		const recorder = new SessionRecorder({
			sessionId: sid,
			guildId: String(job.guild_id),
			channelId: String(job.channel_id),
			title: job.title,
			dir,
			voice,
			client: this.client,
			getRoster: () => this.client.roster(sid),
			log: this.log,
			emptyStopMs: this.config.empty_stop_minutes * 60_000,
			...this.recorderOptions,
		});
		const entry = {
			recorder,
			dir,
			startJob: job,
			stopJob: null,
			settings: job.settings ?? {},
			done: null,
		};
		this.sessions.set(sid, entry);
		recorder.once('stopped', (/** @type {any} */ _m, /** @type {string} */ reason) => {
			entry.done = this.afterStop(sid, entry, reason);
			this.track(entry.done);
		});
		try {
			await recorder.start();
		} catch (err) {
			this.sessions.delete(sid);
			throw err;
		}
		this.client.queueStatus(job.id, 'running');
	}

	/** @param {any} job */
	async stopJob(job) {
		const entry = this.sessions.get(String(job.session_id));
		if (!entry) {
			this.client.queueStatus(
				job.id,
				'failed',
				'No recording of this session is running on this agent.'
			);
			return;
		}
		entry.stopJob = job;
		this.client.queueStatus(job.id, 'running');
		await entry.recorder.stop('stop_job');
	}

	/**
	 * @param {string} sid
	 * @param {{ dir: string, startJob: any, stopJob: any, settings: any }} entry
	 * @param {string} reason
	 */
	async afterStop(sid, entry, reason) {
		const jobs = [entry.startJob, entry.stopJob].filter(Boolean);
		try {
			await this.pipeline(entry.dir, {
				config: this.config,
				settings: entry.settings,
				client: this.client,
				log: this.log,
			});
			for (const j of jobs)
				this.client.queueStatus(
					j.id,
					'done',
					reason === 'stop_job' ? undefined : `Stopped: ${reason}`
				);
			if (this.config.retention === 'server') {
				const days = Number(entry.settings.retention_days);
				cleanupOldSessions(this.config.output_dir, days, {
					keep: new Set([entry.dir, ...[...this.sessions.values()].map((s) => s.dir)]),
					log: this.log,
				});
			}
		} catch (err) {
			const detail = this.log.redact(errMessage(err)).slice(0, 500);
			this.log.error(`Processing session ${sid} failed: ${detail}`);
			try {
				this.client.queueEvent(sid, { type: 'error', detail });
			} catch {
				// the event type is fixed; nothing else to do
			}
			for (const j of jobs) this.client.queueStatus(j.id, 'failed', detail);
		} finally {
			this.sessions.delete(sid);
			await this.client.flush().catch(() => {});
		}
	}

	/** @param {Promise<unknown>} p */
	track(p) {
		this.background.add(p);
		p.finally(() => this.background.delete(p));
	}
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function sleepAbortable(ms, signal) {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				resolve(undefined);
			},
			{ once: true }
		);
	});
}
