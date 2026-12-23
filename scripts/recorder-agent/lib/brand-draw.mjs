import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, FFPROBE, run } from './ffmpeg.mjs';
import { expandTokens, layerRect } from './brand.mjs';
import { measureText, wrapText } from './fonts.mjs';

// Draws a brand's layers onto a Canvas (png.mjs). Images are decoded by ffmpeg, boxes use the
// Canvas shapes, and text is rendered by ffmpeg's drawtext into a coverage mask that is then
// painted in the layer's colour, so a layer can never draw outside its own rectangle.

/** @param {string} v quoted for a filtergraph option value */
const quote = (v) => `'${v.replace(/'/g, `'\\''`)}'`;

/**
 * Pixel size of a picture, as ffmpeg will show it (a rotated phone photo is swapped).
 * @param {string} file
 * @returns {Promise<{ w: number, h: number } | null>}
 */
async function probeSize(file) {
	try {
		const { stdout } = await run(FFPROBE, [
			'-v',
			'error',
			'-select_streams',
			'v:0',
			'-show_entries',
			'stream=width,height:stream_side_data=rotation',
			'-of',
			'json',
			file,
		]);
		const s = JSON.parse(stdout.toString()).streams?.[0];
		if (!s?.width || !s?.height) return null;
		const rot = Math.abs(
			Number(s.side_data_list?.find((/** @type {any} */ d) => 'rotation' in d)?.rotation ?? 0)
		);
		return rot === 90 || rot === 270
			? { w: s.height, h: s.width }
			: { w: s.width, h: s.height };
	} catch {
		return null;
	}
}

/**
 * Decode a picture into a w x h box. `contain` keeps the whole picture inside (the result is
 * as large as it can be and is centred: `ox`, `oy` say where); `cover` fills the box and crops.
 * @param {string} file @param {number} w @param {number} h @param {'contain' | 'cover'} fit
 * @returns {Promise<{ rgba: Uint8Array, w: number, h: number, ox: number, oy: number } | null>}
 */
export async function decodeImage(file, w, h, fit) {
	let fw = w;
	let fh = h;
	let vf;
	if (fit === 'cover') {
		vf = `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},format=rgba`;
	} else {
		const size = await probeSize(file);
		if (!size) return null;
		const k = Math.min(w / size.w, h / size.h);
		fw = Math.max(1, Math.min(w, Math.round(size.w * k)));
		fh = Math.max(1, Math.min(h, Math.round(size.h * k)));
		vf = `scale=${fw}:${fh}:flags=lanczos,format=rgba`;
	}
	try {
		const { stdout } = await run(FFMPEG, [
			'-hide_banner',
			'-loglevel',
			'error',
			'-nostdin',
			'-i',
			file,
			'-vf',
			vf,
			'-frames:v',
			'1',
			'-f',
			'rawvideo',
			'-pix_fmt',
			'rgba',
			'pipe:1',
		]);
		if (stdout.length !== fw * fh * 4) return null;
		return {
			rgba: stdout,
			w: fw,
			h: fh,
			ox: Math.floor((w - fw) / 2),
			oy: Math.floor((h - fh) / 2),
		};
	} catch {
		return null;
	}
}

/**
 * Render lines of text with drawtext into a coverage mask the size of the layer.
 * Every line goes through its own text file with expansion off, so quotes, colons, percent
 * signs, backslashes and braces in the owner's text are plain characters.
 *
 * @param {{
 *   work: string, key: string, lines: string[], width: number, height: number,
 *   size: number, lineHeight: number, align: 'left' | 'center' | 'right', fontFile: string,
 * }} o
 * @returns {Promise<Uint8Array | null>} width*height bytes, 0 to 255
 */
export async function renderTextMask({
	work,
	key,
	lines,
	width,
	height,
	size,
	lineHeight,
	align,
	fontFile,
}) {
	const top = (height - lines.length * lineHeight) / 2;
	const x = align === 'left' ? '0' : align === 'right' ? 'w-text_w' : '(w-text_w)/2';
	const filters = ['format=rgb24'];
	lines.forEach((line, i) => {
		if (!line.trim()) return;
		const name = `${key}-${i}.txt`;
		fs.writeFileSync(path.join(work, name), line, 'utf8');
		filters.push(
			`drawtext=fontfile=${quote(fontFile)}:textfile=${name}:expansion=none:fontcolor=white:fontsize=${size}:x=${x}:y=${Math.round(top + i * lineHeight)}`
		);
	});
	if (filters.length === 1) return null;
	const filterFile = `${key}-filters.txt`;
	fs.writeFileSync(path.join(work, filterFile), filters.join(',\n'));
	try {
		const { stdout } = await run(
			FFMPEG,
			[
				'-hide_banner',
				'-loglevel',
				'error',
				'-nostdin',
				'-f',
				'lavfi',
				'-i',
				`color=c=black:s=${width}x${height}:r=1:d=1`,
				'-/filter:v',
				filterFile,
				'-frames:v',
				'1',
				'-f',
				'rawvideo',
				'-pix_fmt',
				'rgb24',
				'pipe:1',
			],
			{ cwd: work }
		);
		if (stdout.length !== width * height * 3) return null;
		const mask = new Uint8Array(width * height);
		for (let i = 0; i < mask.length; i++) mask[i] = stdout[i * 3 + 1];
		return mask;
	} catch {
		return null;
	}
}

/**
 * Wrap text to a width and keep what fits the height; the last kept line ends in "..." when
 * something was cut.
 * @param {string} text @param {number} size @param {string | null} fontFile
 * @param {number} width @param {number} lineHeight @param {number} height
 */
export function fitText(text, size, fontFile, width, lineHeight, height) {
	const clean = text
		.replace(/\r\n?/g, '\n')
		.replace(/\t/g, ' ')
		.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '');
	let lines = wrapText(clean, size, fontFile, width);
	const maxLines = Math.max(1, Math.floor(height / lineHeight));
	if (lines.length > maxLines) {
		lines = lines.slice(0, maxLines);
		let last = lines[maxLines - 1].trimEnd();
		while (last.length > 0 && measureText(`${last}...`, size, fontFile) > width) {
			last = Array.from(last).slice(0, -1).join('').trimEnd();
		}
		lines[maxLines - 1] = `${last}...`;
	}
	return lines;
}

/**
 * @typedef {{
 *   work: string,
 *   portrait: boolean,
 *   assetFiles: Map<string, string>,
 *   fonts: { regular: string | null, bold: string | null },
 *   tokens: { title?: string, date?: string, brand?: string },
 *   key: string,
 *   log?: import('./log.mjs').Logger,
 * }} DrawContext
 */

/**
 * Draw layers, in order, onto a canvas.
 * @param {import('./png.mjs').Canvas} canvas
 * @param {import('./brand.mjs').Layer[]} layers
 * @param {DrawContext} ctx
 */
export async function drawLayers(canvas, layers, ctx) {
	for (const [index, layer] of layers.entries()) {
		const rect = layerRect(layer, ctx.portrait, canvas);
		if (!rect) continue;
		const opacity = layer.opacity;
		if (opacity <= 0) continue;
		const shorter = Math.min(rect.w, rect.h);
		if (layer.type === 'box') {
			canvas.roundRect(
				rect.x,
				rect.y,
				rect.w,
				rect.h,
				((layer.radius ?? 0) / 100) * shorter,
				{
					fill: layer.fill,
					fillAlpha: opacity,
				}
			);
		} else if (layer.type === 'image') {
			const file = layer.asset ? ctx.assetFiles.get(layer.asset) : undefined;
			if (!file) {
				if (layer.asset)
					ctx.log?.warn(
						`Layer ${layer.id}: picture ${layer.asset} is not available; nothing is drawn.`
					);
				continue;
			}
			const img = await decodeImage(file, rect.w, rect.h, layer.fit ?? 'contain');
			if (!img) {
				ctx.log?.warn(
					`Layer ${layer.id}: picture ${layer.asset} could not be read; nothing is drawn.`
				);
				continue;
			}
			canvas.drawImage(img.rgba, img.w, img.h, rect.x + img.ox, rect.y + img.oy, {
				opacity,
				radius: ((layer.radius ?? 0) / 100) * Math.min(img.w, img.h),
			});
		} else if (layer.type === 'text') {
			const fontFile =
				layer.weight === 'bold' ? ctx.fonts.bold : (ctx.fonts.regular ?? ctx.fonts.bold);
			const text = expandTokens(layer.text ?? '', ctx.tokens);
			if (!fontFile || !text.trim()) continue;
			const size = Math.max(6, Math.round(((layer.size ?? 5) / 100) * canvas.height));
			const lineHeight = Math.round(size * 1.2);
			const lines = fitText(text, size, fontFile, rect.w, lineHeight, rect.h);
			const mask = await renderTextMask({
				work: ctx.work,
				key: `${ctx.key}-${index}`,
				lines,
				width: rect.w,
				height: rect.h,
				size,
				lineHeight,
				align: layer.align ?? 'center',
				fontFile,
			});
			if (mask)
				canvas.drawMask(
					mask,
					rect.w,
					rect.h,
					rect.x,
					rect.y,
					layer.color ?? '#F2F4F8',
					opacity
				);
			else ctx.log?.warn(`Layer ${layer.id}: the text could not be drawn.`);
		}
	}
}

/**
 * The background picture: filled to the canvas (cropped, never stretched), then darkened.
 * @param {import('./png.mjs').Canvas} canvas
 * @param {import('./brand.mjs').BrandSpec} spec @param {Map<string, string>} assetFiles
 * @param {import('./log.mjs').Logger} [log]
 */
export async function drawBackgroundImage(canvas, spec, assetFiles, log) {
	const id = spec.brand.background_image;
	if (!id) return;
	const file = assetFiles.get(id);
	if (!file) {
		log?.warn(`Background picture ${id} is not available; the plain background is used.`);
		return;
	}
	const img = await decodeImage(file, canvas.width, canvas.height, 'cover');
	if (!img) {
		log?.warn(`Background picture ${id} could not be read; the plain background is used.`);
		return;
	}
	canvas.drawImage(img.rgba, img.w, img.h, 0, 0);
	if (spec.brand.background_dim > 0) {
		canvas.roundRect(0, 0, canvas.width, canvas.height, 0, {
			fill: '#000000',
			fillAlpha: spec.brand.background_dim,
		});
	}
}
