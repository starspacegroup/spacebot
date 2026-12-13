// Redaction for every log line and error message. The agent token and the bot token
// must never reach a terminal, a file or the server.

const MASK = '[redacted]';

// Discord bot tokens are three base64url segments joined by dots; JWTs have the same shape.
const TOKEN_SHAPE = /[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{18,}/g;
const BEARER = /\b(Bearer|Bot|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// A Google access token, and the address of a resumable upload (it works without a token).
const GOOGLE_TOKEN = /\bya29\.[A-Za-z0-9._-]{10,}/g;
const UPLOAD_ID = /([?&]upload_id=)[^&\s"']+/gi;
const KEY_VALUE =
	/\b((?:agent_|bot_|api_|access_|auth_)?(?:token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',;}]{4,}/gi;

/**
 * Build a redactor. `secrets` are exact values (read from the environment) that are
 * masked wherever they appear, even when they do not look like a token.
 * @param {Iterable<string | undefined | null>} [secrets]
 * @returns {((text: unknown) => string) & { add: (secret: string | undefined | null) => void }}
 */
export function createRedactor(secrets = []) {
	/** @type {Set<string>} */
	const exact = new Set();
	const add = (/** @type {string | undefined | null} */ secret) => {
		if (typeof secret === 'string' && secret.length >= 6) exact.add(secret);
	};
	for (const s of secrets) add(s);

	const redact = (/** @type {unknown} */ input) => {
		let text = typeof input === 'string' ? input : stringify(input);
		// Longest first so a secret that contains another is masked whole.
		for (const secret of [...exact].sort((a, b) => b.length - a.length)) {
			text = text.split(secret).join(MASK);
		}
		return text
			.replace(GOOGLE_TOKEN, MASK)
			.replace(UPLOAD_ID, (_m, prefix) => `${prefix}${MASK}`)
			.replace(BEARER, (_m, scheme) => `${scheme} ${MASK}`)
			.replace(KEY_VALUE, (_m, prefix) => `${prefix}${MASK}`)
			.replace(TOKEN_SHAPE, MASK);
	};
	redact.add = add;
	return redact;
}

/** @param {unknown} value */
function stringify(value) {
	if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

export const REDACTED = MASK;
