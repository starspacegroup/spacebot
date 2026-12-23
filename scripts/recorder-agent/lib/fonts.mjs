import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// Font lookup (through fontconfig) and text measuring (straight from the font file) for the
// brand text layers. Both degrade quietly: a missing family falls back to the template's
// font, and a font file we cannot read is measured with an average character width.

/**
 * Families to try, best first, for each brand font choice. `sans` is the template's own font
 * (Liberation Sans on most machines), so it has no list: it is the fallback for all the others.
 */
export const BRAND_FONT_FAMILIES = Object.freeze({
	sans: [],
	serif: ['Liberation Serif', 'Noto Serif', 'DejaVu Serif', 'Source Serif 4'],
	mono: ['Liberation Mono', 'DejaVu Sans Mono', 'Noto Sans Mono', 'Courier New'],
	rounded: ['Nunito', 'Varela Round', 'Quicksand', 'Comfortaa', 'M PLUS Rounded 1c'],
	condensed: [
		'Roboto Condensed',
		'Liberation Sans Narrow',
		'DejaVu Sans Condensed',
		'Noto Sans Condensed',
		'Arial Narrow',
	],
});

/** @type {Map<string, { family: string, file: string, variable: boolean } | null>} */
const matchCache = new Map();

/**
 * Ask fontconfig for a font. With `exact`, the answer must really be that family: fc-match
 * always answers with something, so a family that is not installed would otherwise come back
 * as the system default.
 * @param {string} pattern a family name, or a fontconfig pattern
 * @param {{ bold?: boolean, exact?: boolean }} [opts]
 */
export function matchFont(pattern, { bold = false, exact = true } = {}) {
	const key = `${pattern}\u0000${bold}\u0000${exact}`;
	if (matchCache.has(key)) return matchCache.get(key) ?? null;
	/** @type {{ family: string, file: string, variable: boolean } | null} */
	let found = null;
	try {
		const r = spawnSync(
			'fc-match',
			['-f', '%{family}\t%{file}\t%{variable}\n', bold ? `${pattern}:weight=bold` : pattern],
			{ encoding: 'utf8', timeout: 5000 }
		);
		if (r.status === 0) {
			const [family = '', file = '', variable = ''] = r.stdout.trim().split('\t');
			const names = family.split(',').map((n) => n.trim().toLowerCase());
			const ok = !exact || names.includes(pattern.trim().toLowerCase());
			if (ok && file && fs.existsSync(file)) {
				found = {
					family: family.split(',')[0].trim(),
					file,
					variable: /true/i.test(variable),
				};
			}
		}
	} catch {
		// no fontconfig: the caller falls back
	}
	matchCache.set(key, found);
	return found;
}

/**
 * The installed font for a brand font choice: a family name for libass, and a regular and a
 * bold file for drawtext. Null when none of the candidates is installed (use the template's font).
 * @param {string} key sans | serif | mono | rounded | condensed
 * @returns {{ key: string, family: string, regular: string, bold: string } | null}
 */
export function resolveBrandFont(key) {
	const list = BRAND_FONT_FAMILIES[/** @type {keyof typeof BRAND_FONT_FAMILIES} */ (key)] ?? [];
	for (const family of list) {
		const regular = matchFont(family);
		if (!regular) continue;
		const bold = matchFont(family, { bold: true });
		return {
			key,
			family: regular.family,
			regular: regular.file,
			// A variable font cannot be made bold by drawtext: use it as it is.
			bold: bold && !bold.variable ? bold.file : regular.file,
		};
	}
	return null;
}

/**
 * The regular-weight file that goes with a bold one (by file name), or the same file when
 * there is no such sibling.
 * @param {string} boldFile
 */
export function regularFor(boldFile) {
	for (const [from, to] of [
		['-Bold.', '-Regular.'],
		['Bold.', 'Regular.'],
		['-Bold.', '.'],
		['Bold.', '.'],
	]) {
		if (!boldFile.includes(from)) continue;
		const guess = boldFile.replace(from, to);
		if (guess !== boldFile && fs.existsSync(guess)) return guess;
	}
	return boldFile;
}

// Measuring ---------------------------------------------------------------------------

/**
 * @typedef {{ unitsPerEm: number, advance: (code: number) => number }} FontMetrics
 */

/** @type {Map<string, FontMetrics | null>} */
const metricsCache = new Map();

/**
 * Read advance widths from a TrueType or OpenType font file (kerning is ignored: it only
 * ever makes text narrower, so wrapping on these widths is safe).
 * @param {string} file
 * @returns {FontMetrics | null}
 */
export function loadMetrics(file) {
	if (metricsCache.has(file)) return metricsCache.get(file) ?? null;
	/** @type {FontMetrics | null} */
	let m = null;
	try {
		m = parseMetrics(fs.readFileSync(file));
	} catch {
		m = null;
	}
	metricsCache.set(file, m);
	return m;
}

/** @param {Buffer} buf @returns {FontMetrics | null} */
export function parseMetrics(buf) {
	let base = 0;
	if (buf.toString('latin1', 0, 4) === 'ttcf') base = buf.readUInt32BE(12);
	const numTables = buf.readUInt16BE(base + 4);
	/** @type {Record<string, number>} */
	const tables = {};
	for (let i = 0; i < numTables; i++) {
		const rec = base + 12 + i * 16;
		tables[buf.toString('latin1', rec, rec + 4)] = buf.readUInt32BE(rec + 8);
	}
	if (!tables.head || !tables.hhea || !tables.hmtx || !tables.cmap) return null;
	const unitsPerEm = buf.readUInt16BE(tables.head + 18) || 1000;
	const metricCount = buf.readUInt16BE(tables.hhea + 34);
	if (metricCount === 0) return null;
	const hmtx = tables.hmtx;
	const gidAdvance = (/** @type {number} */ gid) =>
		buf.readUInt16BE(hmtx + Math.min(gid, metricCount - 1) * 4);

	// Pick the best Unicode cmap subtable.
	const cmap = tables.cmap;
	const count = buf.readUInt16BE(cmap + 2);
	/** @type {{ offset: number, rank: number } | null} */
	let best = null;
	for (let i = 0; i < count; i++) {
		const platform = buf.readUInt16BE(cmap + 4 + i * 8);
		const encoding = buf.readUInt16BE(cmap + 6 + i * 8);
		const offset = cmap + buf.readUInt32BE(cmap + 8 + i * 8);
		const format = buf.readUInt16BE(offset);
		let rank = 0;
		if (format === 12 && ((platform === 3 && encoding === 10) || platform === 0)) rank = 4;
		else if (format === 4 && ((platform === 3 && encoding === 1) || platform === 0)) rank = 3;
		else if (format === 12 || format === 4) rank = 1;
		if (rank && (!best || rank > best.rank)) best = { offset, rank };
	}
	if (!best) return null;
	const sub = best.offset;
	const format = buf.readUInt16BE(sub);

	/** @param {number} code */
	const glyphOf = (code) => {
		if (format === 12) {
			const n = buf.readUInt32BE(sub + 12);
			let lo = 0;
			let hi = n - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1;
				const g = sub + 16 + mid * 12;
				const start = buf.readUInt32BE(g);
				const end = buf.readUInt32BE(g + 4);
				if (code < start) hi = mid - 1;
				else if (code > end) lo = mid + 1;
				else return buf.readUInt32BE(g + 8) + (code - start);
			}
			return 0;
		}
		if (code > 0xffff) return 0;
		const segX2 = buf.readUInt16BE(sub + 6);
		const ends = sub + 14;
		const starts = ends + segX2 + 2;
		const deltas = starts + segX2;
		const ranges = deltas + segX2;
		for (let s = 0; s < segX2; s += 2) {
			if (code > buf.readUInt16BE(ends + s)) continue;
			const start = buf.readUInt16BE(starts + s);
			if (code < start) return 0;
			const delta = buf.readUInt16BE(deltas + s);
			const range = buf.readUInt16BE(ranges + s);
			if (range === 0) return (code + delta) & 0xffff;
			const at = ranges + s + range + (code - start) * 2;
			if (at + 2 > buf.length) return 0;
			const g = buf.readUInt16BE(at);
			return g === 0 ? 0 : (g + delta) & 0xffff;
		}
		return 0;
	};
	return {
		unitsPerEm,
		advance: (code) => {
			try {
				return gidAdvance(glyphOf(code));
			} catch {
				return unitsPerEm * 0.6;
			}
		},
	};
}

/**
 * Width in pixels of one line of text at a font size, in the given font file. Without a
 * readable font it assumes an average character width (0.58 em).
 * @param {string} text @param {number} size @param {string | null} file
 */
export function measureText(text, size, file) {
	const m = file ? loadMetrics(file) : null;
	let units = 0;
	let em = 1;
	if (m) {
		em = m.unitsPerEm;
		for (const ch of text) units += m.advance(/** @type {number} */ (ch.codePointAt(0)));
	} else {
		units = Array.from(text).length * 0.58;
	}
	return (units / em) * size;
}

/**
 * Break text into lines no wider than `maxWidth`. Paragraphs break at newlines, lines at
 * spaces; a word wider than the whole line is cut between characters.
 * @param {string} text @param {number} size @param {string | null} file @param {number} maxWidth
 * @returns {string[]}
 */
export function wrapText(text, size, file, maxWidth) {
	const width = (/** @type {string} */ s) => measureText(s, size, file);
	/** @type {string[]} */
	const lines = [];
	for (const para of text.split('\n')) {
		const words = para.split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			lines.push('');
			continue;
		}
		let line = '';
		for (const word of words) {
			const tryLine = line ? `${line} ${word}` : word;
			if (width(tryLine) <= maxWidth) {
				line = tryLine;
				continue;
			}
			if (line) lines.push(line);
			line = '';
			if (width(word) <= maxWidth) {
				line = word;
				continue;
			}
			// A word wider than the box: cut it where it no longer fits.
			let chunk = '';
			for (const ch of word) {
				if (chunk && width(chunk + ch) > maxWidth) {
					lines.push(chunk);
					chunk = '';
				}
				chunk += ch;
			}
			line = chunk;
		}
		lines.push(line);
	}
	// Trailing blank lines carry no meaning.
	while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
	return lines;
}
