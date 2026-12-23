/**
 * Serving a stored brand image. The content type is never taken from the upload: it is the type
 * the bytes were sniffed as when they were stored, and it is checked against the allow list again
 * here. `nosniff` and a locked-down CSP mean a browser will not run anything out of the response.
 */
import { ASSET_MIMES, decodeBase64Capped, sniffImage } from '../releases/brand.js';
import type { AssetRow } from '../db/brand.js';

export function imageResponse(asset: AssetRow, cache: string): Response {
	const bytes = decodeBase64Capped(asset.data);
	const sniffed = bytes && bytes !== 'tooBig' ? sniffImage(bytes) : null;
	// Stored data that no longer looks like an allowed image is not served at all.
	if (
		!bytes ||
		bytes === 'tooBig' ||
		!sniffed ||
		!(ASSET_MIMES as readonly string[]).includes(sniffed.mime)
	)
		return new Response('Not found', { status: 404 });
	return new Response(bytes as unknown as BodyInit, {
		headers: {
			'Content-Type': sniffed.mime,
			'Content-Length': String(bytes.length),
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'; sandbox",
			'Cache-Control': cache,
		},
	});
}
