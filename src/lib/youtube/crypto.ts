/**
 * Secrets at rest: AES-GCM with the YOUTUBE_TOKEN_KEY Worker secret (32 bytes, base64).
 * A stored value is `v1.<iv>.<ciphertext>`, both base64url. The `aad` (which server and channel
 * the token belongs to) is authenticated, so a ciphertext copied to another row does not decrypt.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64Url(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64Url(text: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
	const padded =
		text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
	try {
		return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

/** The raw key bytes from the secret, or null when it is not 32 bytes of base64. */
export function keyBytes(secret: string | undefined | null): Uint8Array<ArrayBuffer> | null {
	if (!secret) return null;
	const bytes = fromB64Url(
		secret.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
	);
	return bytes && bytes.length === 32 ? bytes : null;
}

async function importKey(secret: string): Promise<CryptoKey> {
	const bytes = keyBytes(secret);
	if (!bytes) throw new Error('YOUTUBE_TOKEN_KEY must be 32 bytes, base64 encoded.');
	return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(
	secret: string,
	plaintext: string,
	aad: string
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
			await importKey(secret),
			enc.encode(plaintext)
		)
	);
	return `v1.${toB64Url(iv)}.${toB64Url(ct)}`;
}

/** The plaintext, or null when the value is damaged, was made for another row, or the key is wrong. */
export async function decryptSecret(
	secret: string,
	stored: string,
	aad: string
): Promise<string | null> {
	const [version, ivText, ctText] = String(stored ?? '').split('.');
	if (version !== 'v1' || !ivText || !ctText) return null;
	const iv = fromB64Url(ivText);
	const ct = fromB64Url(ctText);
	if (!iv || !ct || iv.length !== 12) return null;
	try {
		const plain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
			await importKey(secret),
			ct
		);
		return dec.decode(plain);
	} catch {
		return null;
	}
}
