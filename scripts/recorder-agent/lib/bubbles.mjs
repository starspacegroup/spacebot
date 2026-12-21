// Speech-bubble captions: each speaker's words appear in a text box inside their own tile,
// one word at a time as they are said. Two people talking at once get two boxes, one in each
// tile, so overlap never mixes lines or hides who said what. Pure functions, no I/O.

import { assColor, assEscape, assTime, groupCaptions } from './captions.mjs';

/** How long a finished caption stays up, and how long it fades. Seconds. */
export const BUBBLE_TIMING = Object.freeze({ linger: 0.6, fadeIn: 0.12, fadeOut: 0.25 });

/**
 * Widest line (in characters) and most lines that fit a bubble. The name tag takes one line
 * when there is room for it.
 * @param {{ w: number, h: number, size: number }} b
 */
export function bubbleFit(b) {
	const pad = Math.round(b.size * 0.3);
	const charWidth = b.size * 0.54;
	const rows = Math.max(1, Math.floor((b.h - pad * 2) / (b.size * 1.2)));
	return {
		pad,
		maxChars: Math.max(8, Math.floor((b.w - pad * 2) / charWidth)),
		maxLines: rows >= 2 ? rows - 1 : 1,
		tag: rows >= 2,
	};
}

/**
 * The timed states of one speaker's captions: each state is the text on screen from `start`
 * to `end`. Words are added as they are spoken, so the box grows without the text jumping.
 *
 * @param {Array<{ word: string, start: number, end: number, speaker: string }>} words one speaker's words
 * @param {{ maxChars: number, maxLines: number }} fit
 */
export function bubbleStates(words, fit) {
	const caps = groupCaptions(words, {
		maxChars: fit.maxChars,
		maxLines: fit.maxLines,
		maxDuration: 8,
		pause: 1.2,
	});
	const states = [];
	caps.forEach((cap, ci) => {
		const next = caps[ci + 1];
		const holdEnd = Math.min(cap.end + BUBBLE_TIMING.linger, next ? next.start : Infinity);
		const lineOf = [];
		cap.lines.forEach((line, li) => line.split(' ').forEach(() => lineOf.push(li)));
		cap.words.forEach((w, k) => {
			const until = k + 1 < cap.words.length ? cap.words[k + 1].start : holdEnd;
			const lines = cap.lines.map(() => /** @type {string[]} */ ([]));
			for (let j = 0; j <= k; j++) lines[lineOf[j]].push(cap.words[j].word);
			states.push({
				start: w.start,
				end: Math.max(until, w.start + 0.1),
				lines: lines.filter((l) => l.length).map((l) => l.join(' ')),
				first: k === 0,
				last: k === cap.words.length - 1,
			});
		});
	});
	return states;
}

/**
 * Build an ASS file with one bubble per speaker.
 *
 * @param {Array<{ word: string, start: number, end: number, speaker: string }>} words
 * @param {Record<string, { name: string, color: string }>} speakers
 * @param {Record<string, { x: number, y: number, w: number, h: number, size: number }>} bubbles bubble box per speaker, in canvas pixels
 * @param {{ width: number, height: number, font: string, window?: { start: number, end: number }, box?: string, boxAlpha?: number }} opts
 */
export function buildBubbleAss(words, speakers, bubbles, opts) {
	const { width, height, font } = opts;
	const ids = Object.keys(speakers).filter((id) => bubbles[id]);
	const box = opts.box ?? '#0D0F14';
	const boxAlpha = opts.boxAlpha ?? 40;
	const out = [
		'[Script Info]',
		'ScriptType: v4.00+',
		`PlayResX: ${width}`,
		`PlayResY: ${height}`,
		'WrapStyle: 2',
		'ScaledBorderAndShadow: yes',
		'',
		'[V4+ Styles]',
		'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
	];
	// BorderStyle 3 draws an opaque box around each line, as wide as the line; Outline is the
	// padding between the text and the edge of that box.
	for (const id of ids) {
		const b = bubbles[id];
		const pad = bubbleFit(b).pad;
		out.push(
			`Style: B${ids.indexOf(id)},${font},${b.size},${assColor('#FFFFFF')},${assColor('#FFFFFF')},${assColor(box, boxAlpha)},${assColor('#000000', 255)},0,0,0,0,100,100,0,0,3,${pad},0,1,${b.x},${width - b.x - b.w},${height - b.y - b.h},1`
		);
	}
	out.push(
		'',
		'[Events]',
		'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
	);
	const win = opts.window;
	const events = [];
	for (const id of ids) {
		const b = bubbles[id];
		const fit = bubbleFit(b);
		const info = speakers[id];
		const mine = words.filter((w) => w.speaker === id);
		for (const st of bubbleStates(mine, fit)) {
			let { start, end } = st;
			if (win) {
				if (end <= win.start || start >= win.end) continue;
				start = Math.max(start, win.start) - win.start;
				end = Math.min(end, win.end) - win.start;
			}
			if (end - start < 0.04) continue;
			const fade = `\\fad(${st.first ? Math.round(BUBBLE_TIMING.fadeIn * 1000) : 0},${st.last ? Math.round(BUBBLE_TIMING.fadeOut * 1000) : 0})`;
			// The name is the first line, in the speaker's colour, inside the same box.
			const tag = fit.tag
				? `{\\b1\\fs${Math.round(b.size * 0.8)}\\c${assColor(info.color)}}${assEscape(info.name)}{\\b0\\fs${b.size}\\c${assColor('#FFFFFF')}}\\N`
				: '';
			const text = st.lines.map(assEscape).join('\\N');
			events.push({
				start,
				line: `Dialogue: 0,${assTime(start)},${assTime(end)},B${ids.indexOf(id)},,0,0,0,,{${fade}}${tag}${text}`,
			});
		}
	}
	events.sort((a, b) => a.start - b.start);
	return out.concat(events.map((e) => e.line)).join('\n') + '\n';
}
