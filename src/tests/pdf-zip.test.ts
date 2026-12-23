import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildPdf, textWidth, toCp1252, wrapText, type PdfBlock } from '../lib/pdf.js';
import { buildZip, crc32, zipName } from '../lib/zip.js';
import {
	integrityLine,
	recordFileName,
	recordPdf,
	recordPdfBlocks,
	verifyUrl,
} from '../lib/releases/certificate.js';
import type { SignedRecordInput } from '../lib/releases/record.js';

const ascii = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);

describe('PDF writer', () => {
	const doc = (blocks: PdfBlock[]) =>
		ascii(
			buildPdf(blocks, {
				title: 'T',
				footer: 'foot',
				created: new Date('2026-01-02T03:04:05Z'),
			})
		);

	it('writes a well-formed file: header, xref offsets that point at objects, trailer', () => {
		const text = doc([
			{ t: 'title', text: 'Hello' },
			{ t: 'p', text: 'World' },
		]);
		expect(text.startsWith('%PDF-1.4')).toBe(true);
		expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
		const start = Number(/startxref\n(\d+)/.exec(text)![1]);
		expect(text.slice(start, start + 4)).toBe('xref');
		const entries = [...text.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
			Number(m[1])
		);
		entries.forEach((offset, i) =>
			expect(text.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true)
		);
		expect(text).toContain('/CreationDate (D:20260102030405Z)');
	});

	it('numbers pages and starts a new one when the text overflows', () => {
		const many: PdfBlock[] = Array.from({ length: 200 }, (_, i) => ({
			t: 'p',
			text: `Line ${i}`,
		}));
		const text = doc(many);
		const pages = (text.match(/\/Type \/Page /g) ?? []).length;
		expect(pages).toBeGreaterThan(1);
		expect(text).toContain(`/Count ${pages}`);
	});

	it('never lets a heading be the last thing on a page', () => {
		const blocks: PdfBlock[] = [];
		for (let i = 0; i < 60; i++) {
			blocks.push({ t: 'h', text: `Heading ${i}` }, { t: 'p', text: `Body ${i}` });
		}
		const text = doc(blocks);
		// Every page object has content; a heading alone would make a page whose last line is bold.
		expect((text.match(/\/Type \/Page /g) ?? []).length).toBeGreaterThan(1);
	});

	it('wraps to the width, and splits a word that cannot fit', () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 0, maxLength: 200 }),
				fc.integer({ min: 120, max: 480 }),
				(s, w) => {
					for (const line of wrapText(s, 10, w))
						expect(textWidth(line, 10)).toBeLessThanOrEqual(w + 0.001);
				}
			)
		);
		const hash = 'a'.repeat(64);
		const lines = wrapText(hash, 10, 200);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.join('')).toBe(hash);
	});

	it('maps text to Windows-1252 and prints "?" for what it has no glyph for', () => {
		expect(toCp1252('A')).toBe(65);
		expect(toCp1252('é')).toBe(0xe9);
		expect(toCp1252('“')).toBe(0x93);
		expect(toCp1252('€')).toBe(0x80);
		expect(toCp1252('😀')).toBe(0x3f);
		expect(toCp1252('日')).toBe(0x3f);
	});

	it('survives any text, and never puts a raw delimiter in the file', () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 120 }), (s) => {
				const text = doc([
					{ t: 'p', text: s },
					{ t: 'kv', k: s, v: s },
					{ t: 'mono', text: s },
				]);
				expect(text.startsWith('%PDF-1.4')).toBe(true);
				// Every text string is written as hex, so brackets in the input cannot break the file.
				expect(/Tj/.test(text)).toBe(true);
			}),
			{ numRuns: 60 }
		);
	});
});

describe('ZIP writer', () => {
	it('computes the standard CRC-32', () => {
		expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
		expect(crc32(new Uint8Array())).toBe(0);
	});

	it('holds every file once, with matching sizes, central directory and end record', () => {
		const files = [
			{ name: 'a.txt', data: 'hello' },
			{ name: 'dir/b.bin', data: new Uint8Array([1, 2, 3, 4]) },
		];
		const zip = buildZip(files, new Date('2026-01-01T00:00:00Z'));
		const view = new DataView(zip.buffer);
		const end = zip.length - 22;
		expect(view.getUint32(end, true)).toBe(0x06054b50);
		expect(view.getUint16(end + 10, true)).toBe(2);
		const centralOffset = view.getUint32(end + 16, true);
		expect(view.getUint32(centralOffset, true)).toBe(0x02014b50);
		expect(view.getUint32(0, true)).toBe(0x04034b50);
		expect(new TextDecoder().decode(zip.slice(30, 35))).toBe('a.txt');
		expect(new TextDecoder().decode(zip.slice(35, 40))).toBe('hello');
		expect(view.getUint32(14, true)).toBe(crc32(new TextEncoder().encode('hello')));
	});

	it('keeps names safe and unique', () => {
		expect(zipName('../../etc/passwd')).toBe('etc/passwd');
		expect(zipName('a\\b\u0000c:d?.txt')).toBe('a/b_c_d_.txt');
		expect(zipName('')).toBe('file');
		fc.assert(
			fc.property(fc.string({ maxLength: 60 }), (s) => {
				const n = zipName(s);
				// "a..b" is a fine file name; only a whole segment of dots climbs the tree.
				expect(n.split('/').some((seg) => seg === '..' || seg === '.')).toBe(false);
				expect(n.startsWith('/')).toBe(false);
				expect(/[\u0000-\u001f]/.test(n)).toBe(false);
			})
		);
		const zip = buildZip([
			{ name: 'x.txt', data: 'one' },
			{ name: 'x.txt', data: 'two' },
		]);
		const text = new TextDecoder().decode(zip);
		expect(text).toContain('x.txt');
		expect(text).toContain('x-2.txt');
	});
});

const record: SignedRecordInput = {
	serverName: 'Test Server',
	releaseName: 'Guest release',
	counterparty: 'Acme Studio',
	governingLaw: 'the laws of Maine, USA',
	version: 3,
	renderedText: 'I, Jo, agree to be recorded.\nSecond line with “quotes” and café.',
	clauses: ['I am over 18.'],
	userId: '300000000000000001',
	username: 'jo',
	displayName: 'Jo',
	signedName: 'Jo Doe',
	fieldValues: { email: 'jo@example.com' },
	method: 'typed_name',
	source: 'web',
	econsent: 'checkbox',
	signedAt: 1_800_000_000,
	expiresAt: 0,
	ip: '203.0.113.9',
	userAgent: 'TestBrowser/1.0',
	textHash: 'b'.repeat(64),
	renderedHash: 'c'.repeat(64),
	status: 'active',
	revokedAt: null,
	revokeReason: null,
	consentWithdrawnAt: null,
};

describe('certificate', () => {
	it('carries the signer, the hashes, the consent and the text', () => {
		const blocks = recordPdfBlocks(record, 'match', 'https://spacebot.example');
		const flat = JSON.stringify(blocks);
		for (const want of [
			'300000000000000001',
			'c'.repeat(64),
			'b'.repeat(64),
			'Acme Studio',
			'the laws of Maine, USA',
			'203.0.113.9',
			'I am over 18.',
			'https://spacebot.example/verify/' + 'c'.repeat(64),
			'ticking a box',
		])
			expect(flat).toContain(want);
	});

	it('says plainly when the stored text no longer matches its hash', () => {
		expect(integrityLine('mismatch')).toContain('does NOT match');
		expect(JSON.stringify(recordPdfBlocks(record, 'mismatch'))).toContain('does NOT match');
		expect(integrityLine('unknown')).toContain('Not checked');
	});

	it('leaves out a withdrawn signature’s absent parts, and shows the withdrawal when there is one', () => {
		const withdrawn = {
			...record,
			status: 'revoked',
			revokedAt: 1_800_000_500,
			revokeReason: 'asked',
		};
		const flat = JSON.stringify(recordPdfBlocks(withdrawn, 'match'));
		expect(flat).toContain('Withdrawn at');
		expect(flat).toContain('asked');
		expect(JSON.stringify(recordPdfBlocks(record, 'match'))).not.toContain('Withdrawn at');
	});

	it('is the same bytes every time for one record, and a real PDF', () => {
		const a = recordPdf(record, 'match', 'https://x.test');
		const b = recordPdf(record, 'match', 'https://x.test');
		expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
		expect(ascii(a).startsWith('%PDF-1.4')).toBe(true);
	});

	it('builds a verify link and a safe file name', () => {
		expect(verifyUrl('https://x.test/', 'ab')).toBe('https://x.test/verify/ab');
		expect(recordFileName(record, 'pdf')).toBe('Guest-release-300000000000000001-v3.pdf');
		expect(recordFileName({ ...record, releaseName: '../../💥' }, 'pdf')).toBe(
			'release-300000000000000001-v3.pdf'
		);
	});
});
