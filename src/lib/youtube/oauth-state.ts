/**
 * The OAuth `state` and PKCE for connecting a YouTube channel.
 *
 * `state` is an HMAC-signed token holding the admin's user id, the server (guild) id, a nonce, an
 * expiry and the PKCE challenge. The PKCE verifier never leaves a short-lived HttpOnly cookie on the
 * admin's own browser, so a state that was captured or forged cannot be completed from another
 * browser: the callback needs the cookie whose hash is in the signed state, and the signed-in
 * user must be the one the state names.
 */
import { fromB64Url, toB64Url } from './crypto.js';

const enc = new TextEncoder();
export const STATE_TTL_SECONDS = 600;
/** The HttpOnly cookie that holds the PKCE verifier between the redirect and the callback. */
export const PKCE_COOKIE = 'yt_pkce';

export type StatePayload = {
	/** Discord user id of the admin who started it. */
	uid: string;
	/** The server it connects to. */
	gid: string;
	nonce: string;
	/** Expiry, seconds since 1970. */
	exp: number;
	/** PKCE challenge (S256) of the verifier in the cookie. */
	cc: string;
};

async function hmacKey(secret: string) {
	return crypto.subtle.importKey(
		'raw',
		enc.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

export async function newPkce(): Promise<{ verifier: string; challenge: string }> {
	const verifier = toB64Url(crypto.getRandomValues(new Uint8Array(48)));
	const challenge = toB64Url(
		new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier)))
	);
	return { verifier, challenge };
}

export const challengeOf = async (verifier: string) =>
	toB64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));

export async function signState(
	input: { uid: string; gid: string; challenge: string },
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000)
): Promise<string> {
	const payload: StatePayload = {
		uid: input.uid,
		gid: input.gid,
		nonce: toB64Url(crypto.getRandomValues(new Uint8Array(16))),
		exp: nowSeconds + STATE_TTL_SECONDS,
		cc: input.challenge,
	};
	const body = toB64Url(enc.encode(JSON.stringify(payload)));
	const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`yt1.${body}`));
	return `yt1.${body}.${toB64Url(new Uint8Array(sig))}`;
}

/** The payload when the signature holds and it has not expired, else null. */
export async function verifyState(
	token: string | null | undefined,
	secret: string,
	nowSeconds = Math.floor(Date.now() / 1000)
): Promise<StatePayload | null> {
	const parts = String(token ?? '').split('.');
	if (parts.length !== 3 || parts[0] !== 'yt1') return null;
	const sig = fromB64Url(parts[2]);
	if (!sig) return null;
	const ok = await crypto.subtle.verify(
		'HMAC',
		await hmacKey(secret),
		sig,
		enc.encode(`yt1.${parts[1]}`)
	);
	if (!ok) return null;
	const bytes = fromB64Url(parts[1]);
	if (!bytes) return null;
	try {
		const p = JSON.parse(new TextDecoder().decode(bytes));
		if (
			typeof p?.uid !== 'string' ||
			typeof p?.gid !== 'string' ||
			typeof p?.cc !== 'string' ||
			typeof p?.exp !== 'number' ||
			p.exp < nowSeconds
		)
			return null;
		return p as StatePayload;
	} catch {
		return null;
	}
}
