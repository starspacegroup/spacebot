/**
 * Shadow metering for Workers AI features: record what a use cost us, never gate it.
 *
 * Nothing here changes what a feature does. A failure to record is logged and swallowed, and the
 * only work on the request path is one INSERT. Pricing: planning/PRICING.md (workspace repo).
 */
import { log } from '../log.js';
import { recordUsage, DM_BUCKET, type UsageKind } from '../db/usage.js';

/**
 * Neurons per million tokens [input, output], as published on the Workers AI pricing page,
 * read 2026-12-13. Models not listed are costed at the most expensive rate below and the row is
 * marked estimated.
 */
export const MODEL_NEURONS_PER_M: Record<string, readonly [number, number]> = {
	'@cf/meta/llama-3.3-70b-instruct-fp8-fast': [26668, 204805],
	'@cf/meta/llama-3.1-8b-instruct-fp8-fast': [4119, 34868],
	'@cf/meta/llama-3.1-8b-instruct-fp8': [13778, 26128],
	'@cf/meta/llama-3.1-8b-instruct': [25608, 75147],
};
const FALLBACK_RATE = MODEL_NEURONS_PER_M['@cf/meta/llama-3.3-70b-instruct-fp8-fast'];

/** A rough token count for text when the reply has no usage: about 4 characters a token. */
export const estimateTokens = (chars: number) =>
	Number.isFinite(chars) && chars > 0 ? Math.ceil(chars / 4) : 0;

export type TokenUse = { inputTokens: number | null; outputTokens: number | null } | null;

/**
 * Neurons for one text completion. Measured when the model is known and the reply carried token
 * counts; otherwise estimated from character lengths.
 */
export function textNeurons(
	model: string,
	usage: TokenUse,
	inputChars: number,
	outputChars: number
): { neurons: number; estimated: boolean } {
	const known = MODEL_NEURONS_PER_M[model];
	const rate = known ?? FALLBACK_RATE;
	const hasIn = typeof usage?.inputTokens === 'number' && usage.inputTokens >= 0;
	const hasOut = typeof usage?.outputTokens === 'number' && usage.outputTokens >= 0;
	const inTok = hasIn ? (usage!.inputTokens as number) : estimateTokens(inputChars);
	const outTok = hasOut ? (usage!.outputTokens as number) : estimateTokens(outputChars);
	const neurons = (inTok * rate[0] + outTok * rate[1]) / 1_000_000;
	return {
		neurons: Number.isFinite(neurons) && neurons > 0 ? neurons : 0,
		estimated: !known || !hasIn || !hasOut,
	};
}

/** Characters in a chat message list (content strings only). */
export function messageChars(messages: unknown): number {
	if (!Array.isArray(messages)) return 0;
	let n = 0;
	for (const m of messages) {
		const c = (m as any)?.content;
		if (typeof c === 'string') n += c.length;
	}
	return n;
}

export type Meter = { kind: UsageKind; guildId?: string | null; ref?: string | null };

/**
 * Record one AI use. Never throws, never gates. Skips silently when there is no D1 binding
 * (e.g. the gateway VM). Use with no server is recorded under the 'dm' bucket.
 */
export async function meterAI(
	db: any,
	meter: Meter | null | undefined,
	quantity: number,
	estimated: boolean
): Promise<void> {
	try {
		if (!db || !meter) return;
		await recordUsage(db, {
			guildId: meter.guildId || DM_BUCKET,
			kind: meter.kind,
			quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 0,
			ref: meter.ref ?? null,
			estimated,
		});
	} catch (err: any) {
		log.warn(`[Usage] Could not record ${meter?.kind} use: ${err?.message ?? err}`);
	}
}
