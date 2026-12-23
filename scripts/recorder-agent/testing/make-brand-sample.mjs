// Writes a sample brand folder (brand.json plus a generated logo and background picture) so
// an owner can try `spacebot-recorder render <session> --brand <folder>` without a server.
//
//   node scripts/recorder-agent/testing/make-brand-sample.mjs ./my-brand
//
// Then edit my-brand/brand.json (the format is in docs/release-brand-spec.md) and render again.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Canvas } from '../lib/png.mjs';

/** A crescent-moon logo mark on a rounded dark square. */
export function makeLogoPng(size = 256, color = '#FF7AC6') {
	const c = new Canvas(size, size);
	c.roundRect(0, 0, size, size, size * 0.22, { fill: '#171E36' });
	c.disc(size * 0.5, size * 0.5, size * 0.3, color);
	c.disc(size * 0.62, size * 0.42, size * 0.26, '#171E36');
	c.disc(size * 0.7, size * 0.7, size * 0.035, '#FFFFFF');
	c.disc(size * 0.76, size * 0.3, size * 0.025, '#FFFFFF');
	return c.toPng();
}

/** A soft diagonal gradient with a few large circles, for the background picture. */
export function makeBackgroundPng(width = 960, height = 540) {
	const c = new Canvas(width, height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const t = (x / width + y / height) / 2;
			const i = (y * width + x) * 4;
			c.data[i] = Math.round(30 + 90 * t);
			c.data[i + 1] = Math.round(20 + 30 * (1 - t));
			c.data[i + 2] = Math.round(90 + 110 * (1 - t));
			c.data[i + 3] = 255;
		}
	}
	c.disc(width * 0.8, height * 0.25, height * 0.45, '#FF7AC6', { alpha: 0.35 });
	c.disc(width * 0.15, height * 0.85, height * 0.35, '#7AD7FF', { alpha: 0.3 });
	return c.toPng();
}

/** @param {string} id @param {Record<string, unknown>} rest */
const text = (id, rest) => ({ id, type: 'text', opacity: 1, portrait: null, ...rest });

/** The sample brand.json content. */
export function sampleSpec() {
	return {
		version: 1,
		brand: {
			name: 'Moonlit Guild',
			accent: '#FF7AC6',
			background: '#0B1020',
			panel: '#171E36',
			text: '#F4F6FF',
			font: 'serif',
			palette: ['#FF7AC6', '#7AD7FF', '#FFD166', '#9B8CFF', '#6BCB77'],
			logo: 'logo',
			background_image: 'bg',
			background_dim: 0.55,
		},
		scenes: {
			intro: {
				seconds: 4,
				layers: [
					{
						id: 'band',
						type: 'box',
						x: 0,
						y: 30,
						w: 100,
						h: 40,
						portrait: { x: 0, y: 30, w: 100, h: 40 },
						opacity: 0.7,
						fill: '#0B1020',
						radius: 0,
					},
					{
						id: 'logo',
						type: 'image',
						x: 8,
						y: 34,
						w: 18,
						h: 32,
						portrait: { x: 35, y: 33, w: 30, h: 17 },
						opacity: 1,
						asset: 'logo',
						fit: 'contain',
						radius: 12,
					},
					text('title', {
						x: 30,
						y: 36,
						w: 62,
						h: 14,
						portrait: { x: 8, y: 50, w: 84, h: 10 },
						size: 8,
						color: '#F4F6FF',
						weight: 'bold',
						align: 'left',
						text: '{title}',
					}),
					text('sub', {
						x: 30,
						y: 51,
						w: 62,
						h: 6,
						portrait: { x: 8, y: 61, w: 84, h: 4.5 },
						size: 3.6,
						color: '#FF7AC6',
						weight: 'normal',
						align: 'left',
						text: '{brand}',
					}),
					text('date', {
						x: 30,
						y: 57,
						w: 62,
						h: 6,
						portrait: { x: 8, y: 65.5, w: 84, h: 4.5 },
						size: 3.6,
						color: '#F4F6FF',
						opacity: 0.8,
						weight: 'normal',
						align: 'left',
						text: '{date}',
					}),
				],
			},
			main: {
				layers: [
					{
						id: 'badge',
						type: 'image',
						x: 1,
						y: 1.5,
						w: 6,
						h: 10,
						portrait: { x: 2, y: 1, w: 14, h: 8 },
						opacity: 1,
						asset: 'logo',
						fit: 'contain',
						radius: 20,
					},
					text('mark', {
						x: 70,
						y: 96.2,
						w: 28,
						h: 3.6,
						portrait: { x: 50, y: 97.6, w: 48, h: 2.3 },
						size: 2,
						color: '#F4F6FF',
						opacity: 0.8,
						weight: 'normal',
						align: 'right',
						text: '{brand}',
					}),
				],
			},
			outro: {
				seconds: 4,
				layers: [
					{
						id: 'logo',
						type: 'image',
						x: 40,
						y: 22,
						w: 20,
						h: 24,
						portrait: { x: 30, y: 24, w: 40, h: 22 },
						opacity: 1,
						asset: 'logo',
						fit: 'contain',
						radius: 12,
					},
					text('thanks', {
						x: 10,
						y: 50,
						w: 80,
						h: 12,
						portrait: { x: 8, y: 49, w: 84, h: 10 },
						size: 7,
						color: '#F4F6FF',
						weight: 'bold',
						align: 'center',
						text: 'Thanks for listening',
					}),
					text('where', {
						x: 10,
						y: 63,
						w: 80,
						h: 8,
						portrait: { x: 8, y: 60, w: 84, h: 5 },
						size: 4,
						color: '#FF7AC6',
						weight: 'normal',
						align: 'center',
						text: '{brand}',
					}),
				],
			},
		},
	};
}

/**
 * Write brand.json and assets/ into `dir`.
 * @param {string} dir
 */
export function writeSampleBrand(dir) {
	fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'brand.json'), `${JSON.stringify(sampleSpec(), null, 2)}\n`);
	fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), makeLogoPng());
	fs.writeFileSync(path.join(dir, 'assets', 'bg.png'), makeBackgroundPng());
	return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const target = path.resolve(process.argv[2] ?? 'brand-sample');
	writeSampleBrand(target);
	process.stdout.write(
		`Wrote ${target}\nTry: spacebot-recorder render <session-dir> --brand ${target}\n`
	);
}
