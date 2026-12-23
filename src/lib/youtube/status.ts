/**
 * The life of an upload. It only moves forward: queued (approved) -> uploading -> processing ->
 * done, with failed and cancelled as ends. A host can put a failed upload back to approved (retry)
 * and can mark a done one deleted (after deleting it on YouTube); the agent can do neither.
 */
export const UPLOAD_STATUSES = [
	'approved',
	'uploading',
	'processing',
	'done',
	'failed',
	'cancelled',
	'deleted',
] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];

/** What the agent may report: never approved, never deleted. */
export const AGENT_STATUSES = ['uploading', 'processing', 'done', 'failed', 'cancelled'] as const;

const FORWARD: Record<UploadStatus, readonly UploadStatus[]> = {
	approved: ['uploading', 'failed', 'cancelled'],
	uploading: ['uploading', 'processing', 'done', 'failed', 'cancelled'],
	processing: ['processing', 'done', 'failed'],
	done: [],
	failed: [],
	cancelled: [],
	deleted: [],
};

/** May the agent move an upload from `from` to `to`? Same status again counts as progress only while it is running. */
export function agentMayMove(from: UploadStatus, to: UploadStatus): boolean {
	return FORWARD[from]?.includes(to) ?? false;
}

/** Statuses that hold the upload slot (a second approval of the same output is refused). */
export const ACTIVE: readonly UploadStatus[] = ['approved', 'uploading', 'processing'];
export const isFinal = (s: UploadStatus) => !ACTIVE.includes(s);

/** Errors shown to owners: a safe, short line, never a token or a URL with a secret in it. */
export function safeError(text: unknown): string {
	return String(text ?? '')
		.replace(/\b(Bearer|Bot|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
		.replace(/\bya29\.[A-Za-z0-9._-]+/g, '[redacted]')
		.replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '[redacted]')
		.replace(/([?&](?:upload_id|access_token|refresh_token|key)=)[^&\s"']+/gi, '$1[redacted]')
		.replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}/g, '[redacted]')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 300);
}
