import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from './session.mjs';
import { enhanceSession, resolveEnhanceOptions } from './enhance.mjs';
import { transcribeSession } from './transcribe.mjs';
import { renderSession, OUTPUT_SPECS } from './render.mjs';
import { AgentError, EXIT } from './errors.mjs';

/**
 * Which transcription provider a job gets. The owner's config decides; a job can only pick
 * between none and local when the config says `auto`. Audio goes to SpaceBot only when the
 * config says `spacebot`, never because a job asked for it.
 *
 * @param {string} configProvider
 * @param {string | undefined} jobProvider
 * @param {import('./log.mjs').Logger} [log]
 * @returns {'none' | 'local' | 'spacebot'}
 */
export function resolveProvider(configProvider, jobProvider, log) {
	if (configProvider !== 'auto') return /** @type {any} */ (configProvider);
	if (jobProvider === 'local' || jobProvider === 'none') return jobProvider;
	if (jobProvider === 'spacebot') {
		log?.warn(
			'The job asked for server transcription, but transcribe.provider is "auto" in your config, so no audio is sent. Set transcribe.provider to "spacebot" to allow it.'
		);
	}
	return 'none';
}

/** Map job output names to the renderer's; unknown names are ignored with the defaults kept. @param {unknown} names @param {string[]} fallback */
export function resolveOutputs(names, fallback) {
	const list = Array.isArray(names) && names.length ? names : fallback;
	return /** @type {Array<keyof typeof OUTPUT_SPECS>} */ (list.filter((n) => n in OUTPUT_SPECS));
}

/**
 * What the dashboard is told exists: kinds are `track_raw` (the Ogg Opus as recorded),
 * `track` (the enhanced FLAC, or the raw one when enhancement is off), `transcript`,
 * `captions`, `manifest`, and the render outputs.
 * @param {string} dir
 * @param {Array<{ name: string, bytes: number, kind: string }>} rendered
 */
export function listArtifacts(dir, rendered = []) {
	const manifest = readManifest(dir);
	/** @type {Array<{ name: string, bytes: number, kind: string }>} */
	const out = [];
	const add = (/** @type {string} */ rel, /** @type {string} */ kind) => {
		const file = path.join(dir, rel);
		if (fs.existsSync(file)) out.push({ name: rel, bytes: fs.statSync(file).size, kind });
	};
	for (const sp of manifest.speakers) {
		if (sp.skipped) continue;
		const enhanced = sp.track_enhanced && fs.existsSync(path.join(dir, sp.track_enhanced));
		if (enhanced) {
			add(sp.track_enhanced, 'track');
			add(sp.track, 'track_raw');
		} else {
			add(sp.track, 'track');
		}
	}
	add('manifest.json', 'manifest');
	add('transcript.json', 'transcript');
	for (const f of ['captions.srt', 'captions.vtt', 'captions.ass']) add(f, 'captions');
	return [...out, ...rendered];
}

/**
 * Everything after a recording: enhance, transcribe, render, tell the server what exists.
 *
 * @param {string} dir session directory
 * @param {{
 *   config: import('./config.mjs').AgentConfig,
 *   settings?: Record<string, any>,
 *   client?: any,
 *   log?: import('./log.mjs').Logger,
 *   flags?: { enhance?: boolean, polish?: boolean, targetLufs?: number },
 *   steps?: Array<'enhance' | 'transcribe' | 'render'>,
 * }} opts
 */
export async function runPipeline(
	dir,
	{ config, settings = {}, client, log, flags, steps = ['enhance', 'transcribe', 'render'] }
) {
	const manifest = readManifest(dir);
	if (manifest.speakers.length === 0) {
		log?.warn('Nobody was recorded in this session, so there is nothing to process.');
		return { files: [] };
	}
	if (steps.includes('enhance')) {
		const opts = resolveEnhanceOptions({ job: settings, config, flags });
		await enhanceSession(dir, {
			enabled: opts.enabled,
			polish: opts.polish,
			targetLufs: opts.targetLufs,
			log,
		});
	}
	if (steps.includes('transcribe')) {
		const provider = resolveProvider(config.transcribe.provider, settings.transcribe, log);
		if (provider === 'spacebot' && !client) {
			throw new AgentError(
				'transcribe.provider is "spacebot" but there is no server connection.',
				{
					code: EXIT.USAGE,
					hint: 'Use `spacebot-recorder run`, or choose the local provider.',
				}
			);
		}
		await transcribeSession(dir, {
			provider,
			language: settings.language ?? config.transcribe.language,
			command: config.transcribe.command,
			model: config.transcribe.model,
			cpuModel: config.transcribe.cpu_model,
			vocabulary: config.transcribe.vocabulary,
			source: /** @type {any} */ (config.transcribe.source),
			template: settings.template ?? config.render.template,
			client,
			log,
		});
	}
	/** @type {Array<{ name: string, bytes: number, kind: string }>} */
	let rendered = [];
	if (steps.includes('render')) {
		rendered = await renderSession(dir, {
			outputs: resolveOutputs(settings.outputs, config.render.outputs),
			template: settings.template ?? config.render.template,
			encoder: /** @type {any} */ (config.render.encoder),
			segmentSeconds: config.render.segment_seconds,
			concurrency: config.render.concurrency,
			client,
			log,
		});
	}
	const files = listArtifacts(dir, rendered);
	if (client && manifest.session_id) {
		client.queueArtifacts(manifest.session_id, files);
		await client.flush();
	}
	return { files };
}

/**
 * Delete finished session folders older than `days`. Only folders named session-* that hold
 * a manifest with an end time are touched, and never one in `keep`.
 * @param {string} outputDir
 * @param {number} days
 * @param {{ keep?: Set<string>, log?: import('./log.mjs').Logger, now?: number }} [opts]
 */
export function cleanupOldSessions(
	outputDir,
	days,
	{ keep = new Set(), log, now = Date.now() } = {}
) {
	/** @type {string[]} */
	const removed = [];
	if (!(days > 0) || !fs.existsSync(outputDir)) return removed;
	for (const name of fs.readdirSync(outputDir)) {
		if (!/^session-[A-Za-z0-9_-]+$/.test(name)) continue;
		const dir = path.join(outputDir, name);
		if (keep.has(dir)) continue;
		try {
			const m = readManifest(dir);
			const ended = Date.parse(m.ended_at ?? '');
			if (Number.isFinite(ended) && now - ended > days * 86_400_000) {
				fs.rmSync(dir, { recursive: true, force: true });
				removed.push(name);
				log?.info(`Deleted ${name} (older than ${days} days).`);
			}
		} catch {
			// not a session folder we understand: leave it alone
		}
	}
	return removed;
}
