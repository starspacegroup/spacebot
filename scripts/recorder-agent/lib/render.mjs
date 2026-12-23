import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AgentError, EXIT } from './errors.mjs';
import { ffmpeg, pickEncoder, probeDuration, run, FFMPEG } from './ffmpeg.mjs';
import { readManifest, trackPath } from './session.mjs';
import { buildAss } from './captions.mjs';
import { buildBubbleAss } from './bubbles.mjs';
import { loadTemplateInfo, speakerColors, resolveFontFile } from './template.mjs';
import { applyBrand, isDefaultScene, resolveBrand } from './brand.mjs';
import { drawBackgroundImage, drawLayers } from './brand-draw.mjs';
import { regularFor } from './fonts.mjs';
import { Canvas, parseHex } from './png.mjs';
import { computeLayout } from './layout.mjs';

// Rendering uses ffmpeg only. The picture is built from a few static images (tiles, avatars,
// rings) that are drawn once, plus per-frame work that ffmpeg streams: a waveform per
// speaker, a ring overlay that is switched on during that speaker's speaking intervals,
// and burned-in captions. Nothing is held in memory: the video is cut into segments
// (default 5 minutes), each rendered by its own ffmpeg process, then joined without
// re-encoding. See README "How the render works".

export { buildEnhanceChain, enhanceSession, resolveEnhanceOptions } from './enhance.mjs';

/** What `render.outputs` names map to. */
export const OUTPUT_SPECS = Object.freeze({
	video16x9: {
		key: '16x9',
		width: 1920,
		height: 1080,
		file: 'video-16x9.mp4',
		kind: 'video16x9',
	},
	video9x16: {
		key: '9x16',
		width: 1080,
		height: 1920,
		file: 'video-9x16.mp4',
		kind: 'video9x16',
	},
	audio: { key: 'audio', width: 0, height: 0, file: 'audio-mix.mp3', kind: 'audio' },
});

const DEFAULT_SEGMENT_SECONDS = 300;
/** showwaves draws faintly; this lifts every channel (colour and alpha together) so the strokes read. */
const WAVE_LIFT =
	"lutrgb=r='clip(val*6,0,255)':g='clip(val*6,0,255)':b='clip(val*6,0,255)':a='clip(val*6,0,255)'";
/** `between()` terms per enable expression. ffmpeg evaluates the whole sum on every frame. */
export const DEFAULT_ENABLE_CHUNK = 60;

/** @param {number} n */
const sec = (n) => (Math.round(n * 1000) / 1000).toString();
/** @param {string} hex */
const ffColor = (hex) => `0x${hex.replace('#', '').toUpperCase()}`;

/**
 * Turn speaking intervals into ffmpeg `enable` expressions for the time range
 * [startMs, endMs) of one segment. Times are local to the segment. A segment with many
 * intervals gets several short expressions (one overlay each) instead of one long one.
 *
 * @param {Array<[number, number]>} intervalsMs
 * @param {number} startMs
 * @param {number} endMs
 * @param {number} [maxTerms]
 * @returns {string[]}
 */
export function buildEnableExpressions(
	intervalsMs,
	startMs,
	endMs,
	maxTerms = DEFAULT_ENABLE_CHUNK
) {
	const terms = [];
	for (const [a, b] of intervalsMs) {
		if (b <= startMs || a >= endMs) continue;
		const from = (Math.max(a, startMs) - startMs) / 1000;
		const to = (Math.min(b, endMs) - startMs) / 1000;
		if (to > from) terms.push(`between(t,${sec(from)},${sec(to)})`);
	}
	const out = [];
	for (let i = 0; i < terms.length; i += Math.max(1, maxTerms)) {
		out.push(terms.slice(i, i + maxTerms).join('+'));
	}
	return out;
}

/** Cut the timeline into segments of whole seconds. @param {number} durationMs @param {number} segmentSeconds */
export function planSegments(durationMs, segmentSeconds) {
	const segMs = Math.max(1, Math.round(segmentSeconds)) * 1000;
	const out = [];
	for (let start = 0, i = 0; start < durationMs; start += segMs, i++) {
		out.push({ index: i, startMs: start, endMs: Math.min(durationMs, start + segMs) });
	}
	return out;
}

/**
 * @typedef {{
 *   user_id: string, name: string, color: string, intervals: Array<[number, number]>, track: string,
 * }} RenderSpeaker
 */

/**
 * The filter graph for one content segment. Input order: 0 the static background image,
 * 1..n one audio track per tile, n+1..2n one ring image per tile.
 *
 * @param {{
 *   layout: ReturnType<typeof computeLayout>,
 *   speakers: RenderSpeaker[],
 *   startMs: number, endMs: number, fps: number, frames: number,
 *   waveScale: string, waveBoost: number,
 *   assFile?: string | null, enableChunk?: number,
 * }} o
 */
export function buildSegmentGraph(o) {
	const { layout, speakers, fps } = o;
	const n = speakers.length;
	// The background is one image: convert it once, then repeat that frame. (Looping the
	// file with -loop 1 would decode the PNG again for every frame.)
	const lines = [
		`[0:v]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=${o.frames}:size=1:start=0,setpts=N/(${fps}*TB)[b0]`,
	];
	let last = 'b0';
	let step = 0;
	const next = () => `b${++step}`;
	speakers.forEach((sp, i) => {
		const t = layout.tiles[i];
		// showwaves draws white with premultiplied alpha; the colour is applied by scaling the
		// channels and the overlay is told the alpha is premultiplied.
		const [cr, cg, cb] = parseHex(sp.color).map((v) => (v / 255).toFixed(4));
		lines.push(
			`[${1 + i}:a]aformat=channel_layouts=mono,volume=${o.waveBoost},showwaves=s=${t.wave.w}x${t.wave.h}:mode=cline:rate=${fps}:colors=white:scale=${o.waveScale},format=rgba,${WAVE_LIFT},colorchannelmixer=rr=${cr}:gg=${cg}:bb=${cb},scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[w${i}]`
		);
		const out = next();
		lines.push(
			`[${last}][w${i}]overlay=x=${t.wave.x}:y=${t.wave.y}:format=yuv420:alpha=premultiplied[${out}]`
		);
		last = out;
	});
	speakers.forEach((sp, i) => {
		const t = layout.tiles[i];
		const exprs = buildEnableExpressions(sp.intervals, o.startMs, o.endMs, o.enableChunk);
		if (exprs.length === 0) return;
		lines.push(
			`[${1 + n + i}:v]format=rgba,scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,split=${exprs.length}${exprs.map((_, k) => `[r${i}_${k}]`).join('')}`
		);
		exprs.forEach((expr, k) => {
			const out = next();
			lines.push(
				`[${last}][r${i}_${k}]overlay=x=${t.x}:y=${t.y}:format=yuv420:enable='${expr}'[${out}]`
			);
			last = out;
		});
	});
	if (o.assFile) {
		lines.push(`[${last}]ass=${o.assFile},format=yuv420p[v]`);
	} else {
		lines.push(`[${last}]format=yuv420p[v]`);
	}
	return lines.join(';\n') + '\n';
}

/**
 * H.264 encoder arguments. Segments are joined without re-encoding, so every segment of
 * one render uses exactly these.
 * @param {'libx264' | 'h264_nvenc'} encoder @param {number} fps
 */
export function encoderArgs(encoder, fps) {
	const common = [
		'-pix_fmt',
		'yuv420p',
		'-colorspace',
		'bt709',
		'-color_primaries',
		'bt709',
		'-color_trc',
		'bt709',
		'-g',
		String(fps * 2),
		'-bf',
		'2',
	];
	if (encoder === 'h264_nvenc') {
		return [
			'-c:v',
			'h264_nvenc',
			'-preset',
			'p4',
			'-rc',
			'vbr',
			'-cq',
			'24',
			'-b:v',
			'0',
			...common,
		];
	}
	return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', ...common];
}

/** @param {string} name */
function shortName(name) {
	const chars = Array.from(name.trim() || 'Speaker');
	return chars.length > 24 ? `${chars.slice(0, 23).join('')}...` : chars.join('');
}

/** @param {string} name */
function initialOf(name) {
	const m = Array.from(name.trim()).find((c) => /[\p{L}\p{N}]/u.test(c));
	return (m ?? '?').toUpperCase();
}

/** Where the font for burned-in text comes from. @param {any} tpl */
function fontSpec(tpl) {
	const file = resolveFontFile(tpl);
	if (!file) {
		throw new AgentError('No font file was found for the video text.', {
			code: EXIT.MISSING_DEPENDENCY,
			hint: 'Install a TrueType font (for example DejaVu or Liberation Sans) or set font_file in the template.',
		});
	}
	return { file, dir: path.dirname(file) };
}

/**
 * Download an avatar once and keep it. Returns the cached file or null.
 * @param {string | null | undefined} url
 * @param {string} cacheDir
 * @param {string} userId
 * @param {{ fetch?: typeof fetch, log?: import('./log.mjs').Logger }} [opts]
 */
export async function cacheAvatar(
	url,
	cacheDir,
	userId,
	{ fetch: doFetch = globalThis.fetch, log } = {}
) {
	if (!url || !/^https?:\/\//i.test(url) || !/^[A-Za-z0-9_-]+$/.test(userId)) return null;
	const file = path.join(cacheDir, `${userId}.img`);
	if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
	try {
		const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.length === 0 || buf.length > 5 * 1024 * 1024) throw new Error('empty or over 5 MB');
		fs.mkdirSync(cacheDir, { recursive: true });
		fs.writeFileSync(file, buf);
		return file;
	} catch (err) {
		log?.warn(
			`Avatar for ${userId} not downloaded (${err instanceof Error ? err.message : err}); using a coloured circle.`
		);
		return null;
	}
}

/** Decode a cached avatar to square RGBA. @param {string} file @param {number} size */
async function decodeAvatar(file, size) {
	try {
		const { stdout } = await runRaw(file, size);
		return stdout.length === size * size * 4 ? stdout : null;
	} catch {
		return null;
	}
}

/** @param {string} file @param {number} size */
function runRaw(file, size) {
	return run(FFMPEG, [
		'-hide_banner',
		'-loglevel',
		'error',
		'-nostdin',
		'-i',
		file,
		'-vf',
		`scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}`,
		'-frames:v',
		'1',
		'-f',
		'rawvideo',
		'-pix_fmt',
		'rgba',
		'pipe:1',
	]);
}

/** @param {string} dir @param {string} name @param {string} text */
function writeText(dir, name, text) {
	fs.writeFileSync(path.join(dir, name), text, 'utf8');
	return name;
}

/**
 * Draw the static layers for one output: the background with tiles and avatars (and the
 * names, through drawtext), and one transparent ring image per tile.
 */
async function buildStaticLayers({
	work,
	layout,
	speakers,
	tpl,
	font,
	avatarFiles,
	brand,
	drawCtx,
}) {
	const canvas = new Canvas(layout.width, layout.height);
	canvas.fill(tpl.background);
	await drawBackgroundImage(canvas, brand.spec, brand.assetFiles, drawCtx.log);
	const drawtexts = [];
	for (let i = 0; i < speakers.length; i++) {
		const sp = speakers[i];
		const t = layout.tiles[i];
		canvas.roundRect(t.x, t.y, t.w, t.h, 28, {
			fill: tpl.panel,
			stroke: tpl.panel_border,
			strokeWidth: 2,
		});
		const { cx, cy, d } = t.avatar;
		canvas.disc(cx, cy, d / 2 + 6, tpl.panel_border, { inner: d / 2 + 2 });
		const rgba = avatarFiles.get(sp.user_id)
			? await decodeAvatar(/** @type {string} */ (avatarFiles.get(sp.user_id)), d)
			: null;
		if (rgba) {
			canvas.circleImage(rgba, d, cx, cy);
		} else {
			canvas.disc(cx, cy, d / 2, sp.color);
			drawtexts.push(
				`drawtext=fontfile='${font.file}':textfile=${writeText(work, `initial-${i}.txt`, initialOf(sp.name))}:expansion=none:fontcolor=0x0D0F14:fontsize=${Math.round(d * 0.5)}:x=${cx}-text_w/2:y=${cy}-text_h/2`
			);
		}
		drawtexts.push(
			`drawtext=fontfile='${font.file}':textfile=${writeText(work, `name-${i}.txt`, shortName(sp.name))}:expansion=none:fontcolor=${ffColor(tpl.text)}:fontsize=${t.name.size}:x=${t.name.cx}-text_w/2:y=${t.name.cy}-text_h/2`
		);
		// The ring image for this tile: tile outline, tint and a ring around the avatar.
		const ring = new Canvas(t.w, t.h);
		ring.roundRect(0, 0, t.w, t.h, 28, {
			fill: sp.color,
			fillAlpha: 0.1,
			stroke: sp.color,
			strokeWidth: tpl.ring.width,
		});
		ring.disc(cx - t.x, cy - t.y, d / 2 + 6 + tpl.ring.width, sp.color, { inner: d / 2 + 6 });
		fs.writeFileSync(path.join(work, `ring-${i}.png`), ring.toPng());
	}
	fs.writeFileSync(path.join(work, 'static-base.png'), canvas.toPng());
	// The brand's `main` layers sit above the tiles and the names, below the rings and captions.
	const mainLayers = brand.spec.scenes.main.layers;
	if (mainLayers.length > 0) {
		const top = new Canvas(layout.width, layout.height);
		await drawLayers(top, mainLayers, { ...drawCtx, key: 'main' });
		fs.writeFileSync(path.join(work, 'main-layer.png'), top.toPng());
		fs.writeFileSync(
			path.join(work, 'static-graph.txt'),
			`[0:v]${drawtexts.length ? drawtexts.join(',\n') : 'null'}[t];\n[t][1:v]overlay=format=auto[o]`
		);
		await ffmpeg(
			[
				'-i',
				'static-base.png',
				'-i',
				'main-layer.png',
				'-/filter_complex',
				'static-graph.txt',
				'-map',
				'[o]',
				'-frames:v',
				'1',
				'-update',
				'1',
				'static.png',
			],
			{ cwd: work }
		);
		return;
	}
	fs.rmSync(path.join(work, 'main-layer.png'), { force: true });
	fs.writeFileSync(
		path.join(work, 'static-text.txt'),
		drawtexts.length ? drawtexts.join(',\n') : 'null'
	);
	await ffmpeg(
		[
			'-i',
			'static-base.png',
			'-/filter:v',
			'static-text.txt',
			'-frames:v',
			'1',
			'-update',
			'1',
			'static.png',
		],
		{ cwd: work }
	);
}

/** Title or outro card as a short video clip. */
async function renderCard({
	work,
	layout,
	tpl,
	font,
	name,
	lines,
	seconds,
	speakers,
	encArgs,
	fps,
	brand,
	drawCtx,
	brandLayers,
}) {
	const canvas = new Canvas(layout.width, layout.height);
	canvas.fill(tpl.background);
	await drawBackgroundImage(canvas, brand.spec, brand.assetFiles, drawCtx.log);
	if (brandLayers) {
		// The owner designed this card: draw their layers and nothing else.
		await drawLayers(canvas, brandLayers, { ...drawCtx, key: name });
	} else {
		const dots = speakers.length;
		const r = Math.round(layout.width * 0.012);
		const gap = r * 3.2;
		speakers.forEach((sp, i) => {
			canvas.disc(
				layout.width / 2 + (i - (dots - 1) / 2) * gap,
				layout.height * 0.62,
				r,
				sp.color
			);
		});
	}
	fs.writeFileSync(path.join(work, `${name}-base.png`), canvas.toPng());
	const big = Math.round(layout.width * (layout.portrait ? 0.07 : 0.045));
	const small = Math.round(big * 0.5);
	const filters = (brandLayers ? [] : lines).map((l, i) => {
		const file = writeText(work, `${name}-${i}.txt`, l);
		const size = i === 0 ? big : small;
		const y = i === 0 ? '(h*0.44-text_h/2)' : '(h*0.52-text_h/2)';
		return `drawtext=fontfile='${font.file}':textfile=${file}:expansion=none:fontcolor=${ffColor(i === 0 ? tpl.text : tpl.muted)}:fontsize=${size}:x=(w-text_w)/2:y=${y}`;
	});
	const fade = Math.min(0.5, seconds / 3);
	// One frame of text, repeated; the fades then run on the repeated frames.
	filters.push(
		`loop=loop=${Math.round(seconds * fps)}:size=1:start=0`,
		`setpts=N/(${fps}*TB)`,
		`fade=t=in:st=0:d=${fade}`,
		`fade=t=out:st=${sec(seconds - fade)}:d=${fade}`,
		'scale=out_color_matrix=bt709:out_range=tv',
		'format=yuv420p'
	);
	fs.writeFileSync(path.join(work, `${name}-filters.txt`), filters.join(',\n'));
	const out = `${name}.mp4`;
	await ffmpeg(
		[
			'-framerate',
			String(fps),
			'-i',
			`${name}-base.png`,
			'-/filter:v',
			`${name}-filters.txt`,
			'-an',
			...encArgs,
			'-frames:v',
			String(Math.round(seconds * fps)),
			out,
		],
		{ cwd: work }
	);
	return out;
}

/** @param {string} s */
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

/**
 * Mix every speaker's track to one MP3.
 * @param {string} out
 * @param {string[]} tracks absolute track paths
 */
async function renderAudioMix(out, tracks) {
	const inputs = tracks.flatMap((t) => ['-i', t]);
	const labels = tracks.map((_, i) => `[${i}:a]`).join('');
	const graph =
		tracks.length === 1
			? '[0:a]alimiter=limit=0.95[m]'
			: `${labels}amix=inputs=${tracks.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95[m]`;
	await ffmpeg([
		...inputs,
		'-filter_complex',
		graph,
		'-map',
		'[m]',
		'-ac',
		'2',
		'-ar',
		'48000',
		'-c:a',
		'libmp3lame',
		'-q:a',
		'4',
		out,
	]);
}

/**
 * Render the outputs for a session.
 *
 * @param {string} dir session directory
 * @param {{
 *   outputs?: Array<keyof typeof OUTPUT_SPECS>,
 *   template?: string,
 *   encoder?: 'auto' | 'libx264' | 'h264_nvenc',
 *   segmentSeconds?: number,
 *   concurrency?: number,
 *   enableChunk?: number,
 *   userTemplateDir?: string,
 *   client?: { brand?: Function, asset?: Function } | null,
 *   brand?: string,
 *   useBrand?: boolean,
 *   keepWork?: boolean,
 *   force?: boolean,
 *   fetch?: typeof fetch,
 *   log?: import('./log.mjs').Logger,
 * }} [options]
 * @returns {Promise<Array<{ name: string, bytes: number, kind: string }>>}
 */
export async function renderSession(dir, options = {}) {
	const log = options.log;
	const manifest = readManifest(dir);
	const { tpl: baseTpl, explicit } = loadTemplateInfo(options.template ?? 'default', {
		userDir: options.userTemplateDir,
	});
	const outputs = options.outputs ?? ['video16x9', 'video9x16', 'audio'];
	for (const o of outputs) {
		if (!(o in OUTPUT_SPECS)) {
			throw new AgentError(
				`Unknown output "${o}". Use: ${Object.keys(OUTPUT_SPECS).join(', ')}.`,
				{ code: EXIT.USAGE }
			);
		}
	}
	const all = manifest.speakers.filter((/** @type {any} */ s) => !s.skipped);
	if (all.length === 0) {
		throw new AgentError(
			'This session has no recorded speakers, so there is nothing to render.',
			{ code: EXIT.FAILURE }
		);
	}
	const videoKeys = /** @type {Array<'video16x9' | 'video9x16'>} */ (
		outputs.filter((o) => o !== 'audio')
	);
	// The brand (server look) is resolved once, and only when a video is going to be drawn.
	// Order of precedence: built-in defaults, then the brand, then what the owner's own
	// template file sets explicitly.
	const brand = videoKeys.length
		? await resolveBrand({
				dir,
				sessionId: manifest.session_id,
				client: options.client,
				brandPath: options.brand,
				fetchEnabled: options.useBrand !== false,
				log,
			})
		: null;
	if (brand) log?.info(`Brand: ${brand.description}.`);
	const tpl = brand ? applyBrand(baseTpl, brand.spec, explicit, { log }) : baseTpl;
	const colors = speakerColors(all, tpl.palette);
	// The grid holds nine tiles: keep the nine who spoke most. Captions still name everyone.
	const spoke = (/** @type {any} */ s) =>
		s.intervals.reduce((n, /** @type {number[]} */ [a, b]) => n + (b - a), 0);
	const tiled = [...all]
		.sort((a, b) => spoke(b) - spoke(a))
		.slice(0, 9)
		.sort((a, b) => all.indexOf(a) - all.indexOf(b));
	/** @type {RenderSpeaker[]} */
	const speakers = tiled.map((/** @type {any} */ s) => ({
		user_id: s.user_id,
		name: s.name,
		color: colors[s.user_id],
		intervals: s.intervals,
		track: trackPath(dir, s),
	}));
	for (const s of speakers) parseHex(s.color);
	const files = [];
	const outDir = dir;

	if (outputs.includes('audio')) {
		log?.info('Mixing audio...');
		const out = path.join(outDir, OUTPUT_SPECS.audio.file);
		await renderAudioMix(
			out,
			all.map((/** @type {any} */ s) => trackPath(dir, s))
		);
		files.push({ name: OUTPUT_SPECS.audio.file, bytes: fs.statSync(out).size, kind: 'audio' });
	}
	if (!brand || videoKeys.length === 0) return files;

	const encoder = pickEncoder(options.encoder ?? 'auto');
	log?.info(`Video encoder: ${encoder}`);
	const font = fontSpec(tpl);
	const avatarDir = path.join(dir, 'work', 'avatars');
	/** @type {Map<string, string | null>} */
	const avatarFiles = new Map();
	for (const s of tiled) {
		avatarFiles.set(
			s.user_id,
			await cacheAvatar(s.avatar_url, avatarDir, s.user_id, { fetch: options.fetch, log })
		);
	}
	const transcriptFile = path.join(dir, 'transcript.json');
	const transcript = fs.existsSync(transcriptFile)
		? JSON.parse(fs.readFileSync(transcriptFile, 'utf8'))
		: {};
	const captions = transcript.captions ?? [];
	const words = transcript.words ?? [];
	const captionInfo = Object.fromEntries(
		all.map((/** @type {any} */ s) => [s.user_id, { name: s.name, color: colors[s.user_id] }])
	);
	const audioFile = path.join(outDir, OUTPUT_SPECS.audio.file);
	if (!fs.existsSync(audioFile))
		await renderAudioMix(
			audioFile,
			all.map((/** @type {any} */ s) => trackPath(dir, s))
		);

	for (const key of videoKeys) {
		const spec = OUTPUT_SPECS[key];
		log?.info(`Rendering ${spec.file} (${spec.width}x${spec.height})...`);
		const out = path.join(outDir, spec.file);
		await renderVideo({
			dir,
			out,
			spec,
			manifest,
			tpl,
			speakers,
			avatarFiles,
			captions,
			words,
			captionInfo,
			encoder,
			font,
			audioFile,
			options,
			brand,
		});
		files.push({ name: spec.file, bytes: fs.statSync(out).size, kind: spec.kind });
	}
	return files;
}

async function renderVideo({
	dir,
	out,
	spec,
	manifest,
	tpl,
	speakers,
	avatarFiles,
	captions,
	words,
	captionInfo,
	encoder,
	font,
	audioFile,
	options,
	brand,
}) {
	const log = options.log;
	const fps = tpl.fps;
	const bubbleStyle = (tpl.captions.style ?? 'bubble') === 'bubble';
	const layout = computeLayout(spec.width, spec.height, speakers.length, {
		bubbles: bubbleStyle,
	});
	const work = path.join(dir, 'work', `render-${spec.key}`);
	fs.mkdirSync(work, { recursive: true });
	const encArgs = encoderArgs(encoder, fps);
	const date = new Date(manifest.started_at).toLocaleDateString('en-US', {
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		timeZone: 'UTC',
	});
	/** @type {import('./brand-draw.mjs').DrawContext} */
	const drawCtx = {
		work,
		portrait: layout.portrait,
		assetFiles: brand.assetFiles,
		fonts: { bold: font.file, regular: tpl.regular_font_file ?? regularFor(font.file) },
		tokens: { title: manifest.title ?? 'Recording', date, brand: brand.spec.brand.name },
		key: 'layer',
		log,
	};
	await buildStaticLayers({ work, layout, speakers, tpl, font, avatarFiles, brand, drawCtx });
	// The picture itself, plus a fingerprint of the brand and its pictures: a changed logo,
	// colour or layer re-renders the segments that were kept from an earlier run.
	const staticHash = sha1(
		`${sha1(fs.readFileSync(path.join(work, 'static.png')).toString('base64'))}\u0002${brand.hash}\u0002${font.file}`
	);

	const fill = (/** @type {string} */ s) =>
		String(s)
			.replace('{title}', manifest.title ?? 'Recording')
			.replace('{date}', date);
	/**
	 * The layers of a branded card, or null when the card is still the default one (then it is
	 * drawn from the template's own title and outro text, as it always was) or has no layers.
	 * @param {'intro' | 'outro'} scene
	 */
	const cardLayers = (scene) => {
		const layers = brand.spec.scenes[scene].layers;
		return layers.length === 0 || isDefaultScene(layers, scene, brand.spec.brand)
			? null
			: layers;
	};
	const titleSeconds = Number(tpl.title.seconds);
	const outroSeconds = Number(tpl.outro.seconds);
	const titleClip = await renderCard({
		work,
		layout,
		tpl,
		font,
		name: 'title',
		lines: [fill(tpl.title.text), fill(tpl.title.subtitle)],
		seconds: titleSeconds,
		speakers,
		encArgs,
		fps,
		brand,
		drawCtx,
		brandLayers: cardLayers('intro'),
	});
	const outroClip = await renderCard({
		work,
		layout,
		tpl,
		font,
		name: 'outro',
		lines: [fill(tpl.outro.text)],
		seconds: outroSeconds,
		speakers,
		encArgs,
		fps,
		brand,
		drawCtx,
		brandLayers: cardLayers('outro'),
	});

	const segmentSeconds = options.segmentSeconds ?? DEFAULT_SEGMENT_SECONDS;
	const segments = planSegments(manifest.duration_ms, segmentSeconds);
	const fontSize =
		spec.height > spec.width
			? tpl.captions.font_size_portrait
			: tpl.captions.font_size_landscape;
	const marginV = Math.round(layout.captionBand * (layout.portrait ? 0.35 : 0.2));
	const concurrency = Math.max(1, options.concurrency ?? 1);

	const names = [];
	let nextIndex = 0;
	const worker = async () => {
		for (;;) {
			const seg = segments[nextIndex++];
			if (!seg) return;
			const name = `seg-${String(seg.index).padStart(5, '0')}.mp4`;
			names[seg.index] = name;
			await renderSegment({ seg, name, total: segments.length });
		}
	};
	/** @param {{ seg: { index: number, startMs: number, endMs: number }, name: string, total: number }} s */
	async function renderSegment({ seg, name, total }) {
		const base = `seg-${String(seg.index).padStart(5, '0')}`;
		const lengthSec = (seg.endMs - seg.startMs) / 1000;
		const frames = Math.max(1, Math.round(lengthSec * fps));
		let assFile = null;
		const from = seg.startMs / 1000;
		const to = seg.endMs / 1000;
		// Bubbles linger after the last word, so look a little past the segment's start.
		const inWindow = bubbleStyle
			? words.some((/** @type {any} */ w) => w.end > from - 1 && w.start < to)
			: captions.some((/** @type {any} */ c) => c.end > from && c.start < to);
		if (inWindow) {
			assFile = `${base}.ass`;
			const ass = bubbleStyle
				? buildBubbleAss(
						words,
						captionInfo,
						Object.fromEntries(
							speakers.map((/** @type {any} */ sp, i) => [
								sp.user_id,
								layout.tiles[i].bubble,
							])
						),
						{
							width: spec.width,
							height: spec.height,
							font: tpl.font,
							window: { start: from, end: to },
							box: tpl.panel,
						}
					)
				: buildAss(captions, captionInfo, {
						width: spec.width,
						height: spec.height,
						font: tpl.font,
						fontSize,
						marginV,
						karaoke: tpl.captions.karaoke,
						window: { start: from, end: to },
					});
			fs.writeFileSync(path.join(work, assFile), ass);
		}
		const graph = buildSegmentGraph({
			layout,
			speakers,
			startMs: seg.startMs,
			endMs: seg.endMs,
			fps,
			frames,
			waveScale: tpl.waveform.scale,
			waveBoost: tpl.waveform.boost,
			assFile: assFile ? `${assFile}:fontsdir='${font.dir}'` : null,
			enableChunk: options.enableChunk,
		});
		fs.writeFileSync(path.join(work, `${base}.graph`), graph);
		const args = [
			'-framerate',
			String(fps),
			'-i',
			'static.png',
			...speakers.flatMap((s) => [
				'-ss',
				sec(seg.startMs / 1000),
				'-t',
				sec(lengthSec),
				'-i',
				s.track,
			]),
			...speakers.flatMap((_, i) => ['-i', `ring-${i}.png`]),
			'-/filter_complex',
			`${base}.graph`,
			'-map',
			'[v]',
			'-an',
			...encArgs,
			'-frames:v',
			String(frames),
			'-fps_mode',
			'cfr',
			name,
		];
		// A segment already rendered with identical inputs is kept (resume after a crash).
		const stamp = sha1(
			[
				graph,
				assFile ? fs.readFileSync(path.join(work, assFile), 'utf8') : '',
				args.join('\u0000'),
				staticHash,
			].join('\u0001')
		);
		const okFile = path.join(work, `${base}.ok`);
		if (
			!options.force &&
			fs.existsSync(path.join(work, name)) &&
			fs.existsSync(okFile) &&
			fs.readFileSync(okFile, 'utf8') === stamp
		) {
			log?.info(`Segment ${seg.index + 1}/${total}: already rendered.`);
			return;
		}
		fs.rmSync(okFile, { force: true });
		await ffmpeg(args, { cwd: work });
		fs.writeFileSync(okFile, stamp);
		log?.info(`Segment ${seg.index + 1}/${total} done.`);
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));

	// Join title, segments and outro without re-encoding, and lay the audio under it.
	const list = [titleClip, ...names, outroClip].map((n) => `file '${n}'`).join('\n');
	fs.writeFileSync(path.join(work, 'concat.txt'), list + '\n');
	const contentSec = segments.reduce(
		(n, s) => n + Math.max(1, Math.round(((s.endMs - s.startMs) / 1000) * fps)) / fps,
		0
	);
	const total = titleSeconds + contentSec + outroSeconds;
	const delayMs = Math.round(titleSeconds * 1000);
	const tmpOut = `${out}.part.mp4`;
	await ffmpeg(
		[
			'-f',
			'concat',
			'-safe',
			'0',
			'-i',
			'concat.txt',
			'-i',
			audioFile,
			'-map',
			'0:v',
			'-map',
			'1:a',
			'-af',
			`adelay=${delayMs}:all=1,apad=whole_dur=${sec(total)}`,
			'-c:v',
			'copy',
			'-c:a',
			'aac',
			'-b:a',
			'160k',
			'-t',
			sec(total),
			'-movflags',
			'+faststart',
			tmpOut,
		],
		{ cwd: work }
	);
	fs.renameSync(tmpOut, out);
	if (!options.keepWork) {
		for (const f of fs.readdirSync(work))
			if (/^(seg-|title|outro)/.test(f) && f.endsWith('.mp4')) fs.rmSync(path.join(work, f));
	}
	log?.info(`Wrote ${path.basename(out)} (${Math.round(await probeDuration(out))} s).`);
}
