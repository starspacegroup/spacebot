/**
 * SVG to PNG conversion using resvg-wasm.
 *
 * Works in both Cloudflare Workers and local Node/Bun environments.
 * Loads the WASM binary from static assets and fetches the Inter font
 * from Google Fonts CDN on first use (cached in memory thereafter).
 */

import { Resvg, initWasm } from '@resvg/resvg-wasm';
import { log } from '$lib/log.js';

let wasmInitialized = false;
let cachedFontData = null;

const FONT_URL =
	'https://fonts.gstatic.com/s/inter/v18/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuLyfMZhrib2Bg-4.ttf';

/**
 * Initialize the resvg WASM module.
 * @param {string} origin - The origin URL to fetch the WASM binary from (e.g. http://localhost:4269)
 */
async function ensureInit(origin) {
	if (wasmInitialized) return;
	// One init at a time: two charts starting together must not both call initWasm.
	initPromise ??= initResvg(origin).finally(() => {
		initPromise = null;
	});
	await initPromise;
}

let initPromise: Promise<void> | null = null;

async function initResvg(origin) {
	try {
		// Cloudflare Workers refuse to compile WebAssembly from bytes ("Wasm code generation
		// disallowed by embedder"); they accept a precompiled module the bundler imports.
		// The import below is the Workers way (see resvgWasmModule in vite.config.js). Where it does not exist (Node, the gateway,
		// tests) the import fails and we fall back to fetching the bytes.
		let source: any = null;
		try {
			// @ts-expect-error resolved by the resvgWasmModule plugin in vite.config.js
			source = (await import('virtual:resvg-wasm')).default;
		} catch {
			source = null;
		}
		if (!source) {
			const resp = await fetch(`${origin}/resvg_bg.wasm`);
			if (!resp.ok) throw new Error(`Failed to fetch WASM: ${resp.status}`);
			source = await resp.arrayBuffer();
		}
		await initWasm(source);
		wasmInitialized = true;
		log.info('[SVG-PNG] resvg WASM initialized');
	} catch (err) {
		// initWasm throws if it already ran in this isolate; that is success, not failure.
		if (String(err).includes('Already initialized')) {
			wasmInitialized = true;
			return;
		}
		log.error('[SVG-PNG] Failed to initialize resvg WASM:', err);
		throw err;
	}
}

/**
 * Load the Inter font for text rendering.
 */
async function loadFont() {
	if (cachedFontData) return cachedFontData;

	try {
		const resp = await fetch(FONT_URL);
		if (!resp.ok) {
			throw new Error(`Failed to fetch font: ${resp.status}`);
		}
		cachedFontData = new Uint8Array(await resp.arrayBuffer());
		log.info(`[SVG-PNG] Font loaded (${cachedFontData.length} bytes)`);
		return cachedFontData;
	} catch (err) {
		log.warn('[SVG-PNG] Failed to load font, text may not render:', err);
		return null;
	}
}

/**
 * Convert an SVG string to a PNG buffer.
 * @param {string} svgString - Complete SVG document
 * @param {string} origin - Origin URL for loading WASM (e.g. http://localhost:4269)
 * @param {Object} [options] - Rendering options
 * @param {number} [options.width=800] - Output width in pixels
 * @returns {Promise<Uint8Array>} PNG image data
 */
export async function svgToPng(svgString, origin, options: { width?: number } = {}) {
	await ensureInit(origin);
	const fontData = await loadFont();

	const resvgOptions = {
		fitTo: {
			mode: 'width' as const,
			value: options.width || 800,
		},
		font: {
			fontBuffers: fontData ? [fontData] : [],
			defaultFontFamily: 'Inter',
		},
		background: '#1e1e1e',
	};

	const resvg = new Resvg(svgString, resvgOptions);
	const rendered = resvg.render();
	const png = rendered.asPng();
	return png;
}

let cachedAvatarBase64 = null;

/**
 * Fetch the bot avatar PNG and return it as a data URI (cached in memory).
 * @param {string} origin - Origin URL (e.g. http://localhost:4269)
 * @returns {Promise<string|null>} data:image/png;base64,... or null on failure
 */
export async function getAvatarBase64(origin) {
	if (cachedAvatarBase64) return cachedAvatarBase64;
	try {
		const resp = await fetch(`${origin}/favicon-192.png`);
		if (!resp.ok) return null;
		const buffer = await resp.arrayBuffer();
		const bytes = new Uint8Array(buffer);
		let binary = '';
		const chunkSize = 8192;
		for (let i = 0; i < bytes.length; i += chunkSize) {
			binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
		}
		cachedAvatarBase64 = `data:image/png;base64,${btoa(binary)}`;
		return cachedAvatarBase64;
	} catch {
		return null;
	}
}

/**
 * Render an SVG small and return its RGBA pixels (4 bytes each). Used to read the dominant color
 * of an image: wrap the image in an SVG, ask for a few dozen pixels across.
 */
export async function svgToPixels(svgString, origin, size = 32) {
	await ensureInit(origin);
	const resvg = new Resvg(svgString, { fitTo: { mode: 'width' as const, value: size } });
	return resvg.render().pixels;
}
