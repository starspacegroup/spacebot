/**
 * A small PDF writer for text documents: titles, headings, paragraphs, label/value lines,
 * monospace blocks and rules, flowed onto A4 pages with a footer and page numbers.
 *
 * Pure: no network, no DOM, no dependencies, so it runs on Cloudflare Workers. It uses the
 * standard Helvetica and Courier fonts that every PDF reader has, so nothing is embedded. Text
 * is encoded as Windows-1252; a character outside it prints as "?". Wrapping uses Helvetica's
 * real widths (bold is measured a little wide, so a line never runs past the margin).
 */

export type PdfBlock =
	| { t: 'title'; text: string }
	| { t: 'h'; text: string }
	| { t: 'p'; text: string }
	| { t: 'kv'; k: string; v: string; mono?: boolean }
	| { t: 'mono'; text: string }
	| { t: 'rule' }
	| { t: 'space'; n?: number };

export interface PdfOptions {
	title: string;
	author?: string;
	subject?: string;
	/** Printed at the foot of every page, left. */
	footer?: string;
	created?: Date;
}

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 56;
const FOOTER_Y = 32;
const BODY_W = PAGE_W - MARGIN * 2;

// Helvetica advance widths for ASCII 32..126, per 1000 em.
const HELV = [
	278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
	556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
	611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
	667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
	222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const CP1252: Record<number, number> = {
	0x20ac: 0x80,
	0x201a: 0x82,
	0x0192: 0x83,
	0x201e: 0x84,
	0x2026: 0x85,
	0x2020: 0x86,
	0x2021: 0x87,
	0x02c6: 0x88,
	0x2030: 0x89,
	0x0160: 0x8a,
	0x2039: 0x8b,
	0x0152: 0x8c,
	0x017d: 0x8e,
	0x2018: 0x91,
	0x2019: 0x92,
	0x201c: 0x93,
	0x201d: 0x94,
	0x2022: 0x95,
	0x2013: 0x96,
	0x2014: 0x97,
	0x02dc: 0x98,
	0x2122: 0x99,
	0x0161: 0x9a,
	0x203a: 0x9b,
	0x0153: 0x9c,
	0x017e: 0x9e,
	0x0178: 0x9f,
};

/** The Windows-1252 byte for a character, or 0x3f ("?") when it has none. */
export function toCp1252(ch: string): number {
	const c = ch.codePointAt(0) ?? 0x3f;
	if (c === 9) return 0x20;
	if (c >= 0x20 && c <= 0x7e) return c;
	if (c >= 0xa0 && c <= 0xff) return c;
	return CP1252[c] ?? 0x3f;
}

function glyphWidth(byte: number, font: 'F1' | 'F2' | 'F3'): number {
	if (font === 'F3') return 600;
	const w = byte >= 32 && byte <= 126 ? HELV[byte - 32] : 556;
	return font === 'F2' ? w * 1.06 : w;
}

/** Width of `text` in points at `size`. */
export function textWidth(text: string, size: number, font: 'F1' | 'F2' | 'F3' = 'F1'): number {
	let w = 0;
	for (const ch of text) w += glyphWidth(toCp1252(ch), font);
	return (w * size) / 1000;
}

/** Break `text` into lines no wider than `maxWidth`. Words longer than a line are split. */
export function wrapText(
	text: string,
	size: number,
	maxWidth: number,
	font: 'F1' | 'F2' | 'F3' = 'F1'
): string[] {
	const out: string[] = [];
	for (const para of String(text).replace(/\r\n?/g, '\n').split('\n')) {
		if (!para.trim()) {
			out.push('');
			continue;
		}
		let line = '';
		const flush = () => {
			out.push(line);
			line = '';
		};
		for (const word of para.split(/ +/)) {
			if (!word) continue;
			const next = line ? `${line} ${word}` : word;
			if (textWidth(next, size, font) <= maxWidth) {
				line = next;
				continue;
			}
			if (line) flush();
			if (textWidth(word, size, font) <= maxWidth) {
				line = word;
				continue;
			}
			// A word wider than the line (a hash, a URL): cut it where it fills the width.
			let chunk = '';
			for (const ch of word) {
				if (textWidth(chunk + ch, size, font) > maxWidth) {
					out.push(chunk);
					chunk = ch;
				} else chunk += ch;
			}
			line = chunk;
		}
		if (line) flush();
	}
	return out;
}

const hex = (text: string) =>
	'<' +
	[...text]
		.map((ch) => toCp1252(ch).toString(16).padStart(2, '0'))
		.join('')
		.toUpperCase() +
	'>';

/** A PDF text string for the document info: UTF-16BE with a byte-order mark. */
const utf16 = (text: string) => {
	let s = 'FEFF';
	for (let i = 0; i < text.length; i++) s += text.charCodeAt(i).toString(16).padStart(4, '0');
	return `<${s.toUpperCase()}>`;
};

const num = (n: number) => (Math.round(n * 100) / 100).toString();

interface Line {
	font: 'F1' | 'F2' | 'F3';
	size: number;
	text: string;
	x: number;
	/** Space taken by this line, in points. */
	lead: number;
	/** Draw a rule instead of text. */
	rule?: boolean;
	/** Keep this line on the page of the next one (a heading stays with its text). */
	keep?: boolean;
	gray?: number;
}

function layout(blocks: PdfBlock[]): Line[] {
	const lines: Line[] = [];
	for (const b of blocks) {
		if (b.t === 'title') {
			for (const text of wrapText(b.text, 20, BODY_W, 'F2'))
				lines.push({ font: 'F2', size: 20, text, x: MARGIN, lead: 26 });
			lines.push({ font: 'F1', size: 4, text: '', x: MARGIN, lead: 6 });
		} else if (b.t === 'h') {
			lines.push({ font: 'F1', size: 6, text: '', x: MARGIN, lead: 8, keep: true });
			for (const text of wrapText(b.text, 12.5, BODY_W, 'F2'))
				lines.push({ font: 'F2', size: 12.5, text, x: MARGIN, lead: 17, keep: true });
		} else if (b.t === 'p') {
			for (const text of wrapText(b.text, 10, BODY_W))
				lines.push({ font: 'F1', size: 10, text, x: MARGIN, lead: 14 });
			lines.push({ font: 'F1', size: 3, text: '', x: MARGIN, lead: 4 });
		} else if (b.t === 'kv') {
			const labelW = 128;
			const vFont = b.mono ? 'F3' : 'F1';
			const vSize = b.mono ? 8.5 : 10;
			const label = wrapText(b.k, 9, labelW - 6, 'F2');
			const value = wrapText(b.v || '-', vSize, BODY_W - labelW, vFont);
			const rows = Math.max(label.length, value.length);
			for (let i = 0; i < rows; i++) {
				if (label[i])
					lines.push({
						font: 'F2',
						size: 9,
						text: label[i],
						x: MARGIN,
						lead: 0,
						gray: 0.35,
					});
				lines.push({
					font: vFont,
					size: vSize,
					text: value[i] ?? '',
					x: MARGIN + labelW,
					lead: 14,
				});
			}
		} else if (b.t === 'mono') {
			for (const text of wrapText(b.text, 8.5, BODY_W, 'F3'))
				lines.push({ font: 'F3', size: 8.5, text, x: MARGIN, lead: 12 });
			lines.push({ font: 'F1', size: 3, text: '', x: MARGIN, lead: 4 });
		} else if (b.t === 'rule') {
			lines.push({ font: 'F1', size: 1, text: '', x: MARGIN, lead: 10, rule: true });
		} else {
			lines.push({ font: 'F1', size: 1, text: '', x: MARGIN, lead: b.n ?? 10 });
		}
	}
	return lines;
}

/** Build the PDF file's bytes. */
export function buildPdf(blocks: PdfBlock[], opts: PdfOptions): Uint8Array {
	const lines = layout(blocks);
	const top = PAGE_H - MARGIN;
	const bottom = MARGIN + 14;
	type Placed = Line & { y: number };
	const pages: Placed[][] = [[]];
	let y = top;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// A heading never ends a page: it moves to the next one with the line it introduces.
		let need = line.lead;
		for (let j = i; lines[j]?.keep && j + 1 < lines.length; j++) need += lines[j + 1].lead;
		if (y - need < bottom && pages[pages.length - 1].length) {
			pages.push([]);
			y = top;
		}
		pages[pages.length - 1].push({ ...line, y });
		y -= line.lead;
	}

	const total = pages.length;
	const objects: string[] = [];
	const add = (body: string) => {
		objects.push(body);
		return objects.length;
	};

	// 1 catalog, 2 pages (filled in last), 3-5 fonts, 6 info.
	add('<< /Type /Catalog /Pages 2 0 R >>');
	add('');
	add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
	add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
	add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
	const created = opts.created ?? new Date();
	const d = created.toISOString().replace(/[-:T]/g, '').slice(0, 14);
	add(
		`<< /Title ${utf16(opts.title)} /Author ${utf16(opts.author ?? 'SpaceBot')} /Subject ${utf16(
			opts.subject ?? ''
		)} /Creator ${utf16('SpaceBot')} /Producer ${utf16('SpaceBot')} /CreationDate (D:${d}Z) >>`
	);

	const kids: number[] = [];
	pages.forEach((page, index) => {
		let stream = '';
		for (const line of page) {
			if (line.rule) {
				const ry = line.y - 8;
				stream += `0.75 G 0.6 w ${num(MARGIN)} ${num(ry)} m ${num(PAGE_W - MARGIN)} ${num(ry)} l S\n`;
			} else if (line.text) {
				stream += `BT ${num(line.gray ?? 0)} g /${line.font} ${num(line.size)} Tf ${num(line.x)} ${num(
					line.y - line.size
				)} Td ${hex(line.text)} Tj ET\n`;
			}
		}
		stream += `BT 0.45 g /F1 8 Tf ${num(MARGIN)} ${FOOTER_Y} Td ${hex(opts.footer ?? '')} Tj ET\n`;
		const label = `Page ${index + 1} of ${total}`;
		stream += `BT 0.45 g /F1 8 Tf ${num(PAGE_W - MARGIN - textWidth(label, 8))} ${FOOTER_Y} Td ${hex(label)} Tj ET\n`;
		const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
		kids.push(
			add(
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(PAGE_W)} ${num(PAGE_H)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${content} 0 R >>`
			)
		);
	});
	objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>`;

	let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	// Every character above is in 0x00-0xff, so one byte each.
	const bytes = new Uint8Array(out.length);
	for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
	return bytes;
}
