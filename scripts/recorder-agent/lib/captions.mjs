// Caption grouping and the SRT / WebVTT / ASS writers. Pure functions, no I/O.

export const CAPTION_LIMITS = Object.freeze({
	maxChars: 42, // per line
	maxLines: 2,
	maxDuration: 6, // seconds
	pause: 0.7, // seconds of silence that ends a caption
});

/**
 * @typedef {{ word: string, start: number, end: number }} TimedWord
 * @typedef {TimedWord & { speaker: string }} SpeakerWord
 * @typedef {{ speaker: string, start: number, end: number, lines: string[], text: string, words: TimedWord[] }} Caption
 */

/**
 * Split a word that is longer than a line into pieces, sharing its time in proportion.
 * @param {SpeakerWord} w
 * @param {number} max
 */
function splitLong(w, max) {
	if (w.word.length <= max) return [w];
	const pieces = [];
	const count = Math.ceil(w.word.length / max);
	const span = w.end - w.start;
	for (let i = 0; i < count; i++) {
		pieces.push({
			speaker: w.speaker,
			word: w.word.slice(i * max, (i + 1) * max),
			start: w.start + (span * i) / count,
			end: w.start + (span * (i + 1)) / count,
		});
	}
	return pieces;
}

/**
 * Group words from all speakers into caption lines.
 *
 * A caption ends at a speaker change, a pause longer than `pause`, when the next word
 * would not fit in `maxLines` lines of `maxChars`, or when it would run past `maxDuration`.
 * Words are kept in start-time order and none is dropped (a word longer than a line is
 * split in pieces, a word longer than `maxDuration` is shortened).
 *
 * @param {SpeakerWord[]} input
 * @param {Partial<typeof CAPTION_LIMITS>} [limits]
 * @returns {Caption[]}
 */
export function groupCaptions(input, limits = {}) {
	const { maxChars, maxLines, maxDuration, pause } = { ...CAPTION_LIMITS, ...limits };
	const words = input
		.map((w, i) => ({ w, i }))
		.filter(({ w }) => String(w.word ?? '').trim() !== '')
		.flatMap(({ w, i }) => {
			const start = Number(w.start);
			const end = Math.min(Math.max(Number(w.end), start), start + maxDuration);
			// "New York" arrives as one token from some engines; keep one word per entry.
			const parts = String(w.word).trim().split(/\s+/);
			return parts.map((word, k) => ({
				i,
				w: {
					speaker: String(w.speaker),
					word,
					start: start + ((end - start) * k) / parts.length,
					end: start + ((end - start) * (k + 1)) / parts.length,
				},
			}));
		})
		.sort((a, b) => a.w.start - b.w.start || a.i - b.i)
		.flatMap(({ w }) => splitLong(w, maxChars));

	/** @type {Caption[]} */
	const captions = [];
	/** @type {{ speaker: string, start: number, end: number, lines: TimedWord[][] } | null} */
	let cur = null;
	const finish = () => {
		if (!cur) return;
		const lines = cur.lines.map((l) => l.map((x) => x.word).join(' '));
		captions.push({
			speaker: cur.speaker,
			start: cur.start,
			end: cur.end,
			lines,
			text: lines.join('\n'),
			words: cur.lines.flat(),
		});
		cur = null;
	};

	for (const w of words) {
		if (cur) {
			const prev = cur.lines[cur.lines.length - 1].at(-1)?.word ?? '';
			const sentenceEnd =
				/[.!?]["')\]]*$/.test(prev) && w.start - cur.start > maxDuration / 2;
			if (
				w.speaker !== cur.speaker ||
				w.start - cur.end > pause ||
				w.end - cur.start > maxDuration ||
				sentenceEnd
			) {
				finish();
			}
		}
		if (cur) {
			const line = cur.lines[cur.lines.length - 1];
			const used = line.reduce((n, x) => n + x.word.length, 0) + line.length - 1;
			if (used + 1 + w.word.length <= maxChars) {
				line.push(w);
			} else if (cur.lines.length < maxLines) {
				cur.lines.push([w]);
			} else {
				finish();
			}
		}
		if (!cur) cur = { speaker: w.speaker, start: w.start, end: w.start, lines: [[w]] };
		cur.end = Math.max(cur.end, w.end);
	}
	finish();
	return captions;
}

/** @param {number} seconds @param {string} sep */
function hms(seconds, sep) {
	const total = Math.max(0, Math.round(seconds * 1000));
	const ms = total % 1000;
	const s = Math.floor(total / 1000) % 60;
	const m = Math.floor(total / 60000) % 60;
	const h = Math.floor(total / 3600000);
	const p = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0');
	return `${p(h)}:${p(m)}:${p(s)}${sep}${p(ms, 3)}`;
}

/** @param {number} seconds */
export function assTime(seconds) {
	const total = Math.max(0, Math.round(seconds * 100));
	const cs = total % 100;
	const s = Math.floor(total / 100) % 60;
	const m = Math.floor(total / 6000) % 60;
	const h = Math.floor(total / 360000);
	return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * @typedef {Record<string, { name: string, color: string }>} SpeakerInfo
 */

/**
 * @param {Caption[]} captions
 * @param {SpeakerInfo} speakers
 */
export function buildSrt(captions, speakers) {
	return captions
		.map((c, i) => {
			const name = speakers[c.speaker]?.name ?? c.speaker;
			return `${i + 1}\n${hms(c.start, ',')} --> ${hms(c.end, ',')}\n[${name}] ${c.lines.join('\n')}\n`;
		})
		.join('\n');
}

/** @param {string} s */
const vttEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * @param {Caption[]} captions
 * @param {SpeakerInfo} speakers
 */
export function buildVtt(captions, speakers) {
	const body = captions
		.map((c, i) => {
			const name = vttEscape(speakers[c.speaker]?.name ?? c.speaker);
			return `${i + 1}\n${hms(c.start, '.')} --> ${hms(c.end, '.')}\n<v ${name}>${vttEscape(c.lines.join('\n'))}\n`;
		})
		.join('\n');
	return `WEBVTT\n\n${body}`;
}

/**
 * "#RRGGBB" to the ASS colour order &HAABBGGRR.
 * @param {string} hex
 * @param {number} [alpha] 0 opaque .. 255 transparent
 */
export function assColor(hex, alpha = 0) {
	const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!m) throw new Error(`Not a #RRGGBB colour: ${hex}`);
	const a = alpha.toString(16).padStart(2, '0');
	return `&H${a}${m[3]}${m[2]}${m[1]}`.toUpperCase();
}

/** @param {string} s */
export function assEscape(s) {
	return s
		.replace(/\\/g, '/')
		.replace(/[{}]/g, (c) => (c === '{' ? '(' : ')'))
		.replace(/\r?\n/g, ' ');
}

/**
 * Build an ASS file. Each speaker gets a style in their colour; the speaker's name is the
 * first line. `window` cuts the captions to a time range and shifts them to start at 0,
 * which is how the renderer gives each video segment its own small file.
 *
 * @param {Caption[]} captions
 * @param {SpeakerInfo} speakers
 * @param {{
 *   width?: number, height?: number, font?: string, fontSize?: number, marginV?: number,
 *   marginH?: number, karaoke?: boolean, outline?: number, window?: { start: number, end: number },
 * }} [opts]
 */
export function buildAss(captions, speakers, opts = {}) {
	const width = opts.width ?? 1920;
	const height = opts.height ?? 1080;
	const font = opts.font ?? 'Sans';
	const size = opts.fontSize ?? 54;
	const marginV = opts.marginV ?? 60;
	const marginH = opts.marginH ?? 80;
	const outline = opts.outline ?? 3;
	const ids = Object.keys(speakers);
	const styleOf = (/** @type {string} */ id) => `S${Math.max(0, ids.indexOf(id))}`;
	const lines = [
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
	const sorted = ids.length ? ids : ['unknown'];
	for (const id of sorted) {
		const color = speakers[id]?.color ?? '#FFFFFF';
		// Karaoke fills from Secondary to Primary: dim to the speaker colour.
		lines.push(
			`Style: ${styleOf(id)},${font},${size},${assColor(color)},${assColor('#8A8F9C')},${assColor('#000000')},${assColor('#000000', 128)},-1,0,0,0,100,100,0,0,1,${outline},1,2,${marginH},${marginH},${marginV},1`
		);
	}
	lines.push(
		'',
		'[Events]',
		'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
	);
	const win = opts.window;
	for (const c of captions) {
		let { start, end } = c;
		if (win) {
			if (end <= win.start || start >= win.end) continue;
			start = Math.max(start, win.start) - win.start;
			end = Math.min(end, win.end) - win.start;
		}
		if (end - start < 0.2) end = start + 0.2;
		const name = assEscape(speakers[c.speaker]?.name ?? c.speaker);
		const label = `{\\b1\\fscx75\\fscy75}${name}{\\b0\\fscx100\\fscy100}\\N`;
		let text;
		if (opts.karaoke) {
			let n = 0;
			text = c.lines
				.map((line) => {
					const parts = line.split(' ').map(() => {
						const w = c.words[n];
						const next = c.words[n + 1];
						n++;
						const span = (next ? next.start : w.end) - w.start;
						return `{\\kf${Math.max(1, Math.round(span * 100))}}${assEscape(w.word)}`;
					});
					return parts.join(' ');
				})
				.join('\\N');
		} else {
			text = c.lines.map(assEscape).join('\\N');
		}
		lines.push(
			`Dialogue: 0,${assTime(start)},${assTime(end)},${styleOf(c.speaker)},,0,0,0,,${label}${text}`
		);
	}
	return lines.join('\n') + '\n';
}
