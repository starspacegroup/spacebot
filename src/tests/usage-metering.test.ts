import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { createSqliteD1 } from './helpers/sqlite-d1';
import {
	UNIT_COST,
	USAGE_KINDS,
	costOf,
	priceMicros,
	recordUsage,
	usageByServer,
	canUseHosted,
	getAllUsageAccounts,
	setUsageAccount,
	isUsageKind,
} from '../lib/db/usage.js';
import {
	meterAI,
	textNeurons,
	estimateTokens,
	messageChars,
	MODEL_NEURONS_PER_M,
} from '../lib/ai/meter.js';

/** Only the usage tables from 0127, so the test does not depend on the rest of that migration. */
function usageDb() {
	const sql = readFileSync('migrations/0127_release_rooms.sql', 'utf8');
	const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS usage_\w+ \([\s\S]*?\n\);/g)].map(
		(m) => m[0]
	);
	expect(tables.length).toBe(2);
	return createSqliteD1(tables.join('\n'));
}

describe('the usage kinds', () => {
	it('every kind has a unit, a whole cost in micros and a dated source', () => {
		for (const k of USAGE_KINDS) {
			const c = UNIT_COST[k];
			expect(c.unit.length).toBeGreaterThan(0);
			expect(Number.isSafeInteger(c.costMicros) && c.costMicros >= 0).toBe(true);
			expect(c.source).toMatch(/2026-\d\d-\d\d/);
		}
	});

	it('only transcription is gated; the AI kinds are shadow-metered', () => {
		expect(USAGE_KINDS.filter((k) => UNIT_COST[k].gated)).toEqual(['transcription']);
		expect(isUsageKind('ai_chat')).toBe(true);
		expect(isUsageKind('toString')).toBe(false);
	});

	it('a neuron costs 11 micros ($0.011 per 1,000)', () => {
		expect(costOf('ai_chat', 1000)).toBe(11_000);
		expect(priceMicros(costOf('ai_chat', 1000))).toBe(13_200);
	});

	it('property: cost is monotonic and never negative for every kind', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...USAGE_KINDS),
				fc.double({ min: 0, max: 1e7, noNaN: true }),
				fc.double({ min: 0, max: 1e7, noNaN: true }),
				(k, a, b) => {
					const [lo, hi] = a <= b ? [a, b] : [b, a];
					expect(costOf(k, lo)).toBeGreaterThanOrEqual(0);
					expect(costOf(k, lo)).toBeLessThanOrEqual(costOf(k, hi));
				}
			)
		);
	});
});

describe('token to neuron maths', () => {
	it('uses the published rates when the reply has token counts', () => {
		const r = textNeurons(
			'@cf/meta/llama-3.3-70b-instruct-fp8-fast',
			{ inputTokens: 1_000_000, outputTokens: 1_000_000 },
			0,
			0
		);
		expect(r).toEqual({ neurons: 26668 + 204805, estimated: false });
	});

	it('estimates from characters when usage is missing, and says so', () => {
		const r = textNeurons('@cf/meta/llama-3.3-70b-instruct-fp8-fast', null, 4000, 400);
		expect(r.estimated).toBe(true);
		expect(r.neurons).toBeCloseTo((1000 * 26668 + 100 * 204805) / 1e6);
	});

	it('an unknown model is costed at the dearest rate and marked estimated', () => {
		const r = textNeurons('@cf/x/unknown', { inputTokens: 10, outputTokens: 10 }, 0, 0);
		expect(r.estimated).toBe(true);
		expect(r.neurons).toBeCloseTo((10 * 26668 + 10 * 204805) / 1e6);
	});

	it('property: neurons are finite and never negative, whatever comes back', () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...Object.keys(MODEL_NEURONS_PER_M), 'other'),
				fc.option(
					fc.record({
						inputTokens: fc.option(fc.integer({ min: -5, max: 1e7 })),
						outputTokens: fc.option(fc.integer({ min: -5, max: 1e7 })),
					})
				),
				fc.integer({ min: -10, max: 1e7 }),
				fc.integer({ min: -10, max: 1e7 }),
				(model, usage, i, o) => {
					const r = textNeurons(model, usage as any, i, o);
					expect(Number.isFinite(r.neurons)).toBe(true);
					expect(r.neurons).toBeGreaterThanOrEqual(0);
				}
			)
		);
	});

	it('counts message characters and estimates tokens', () => {
		expect(messageChars([{ content: 'abcd' }, { content: 5 }, null, { content: 'ef' }])).toBe(
			6
		);
		expect(messageChars('nope')).toBe(0);
		expect(estimateTokens(5)).toBe(2);
		expect(estimateTokens(NaN)).toBe(0);
	});
});

describe('shadow metering', () => {
	it('records a row with the estimated flag, under the server or the dm bucket', async () => {
		const db = usageDb();
		await meterAI(db, { kind: 'ai_chat', guildId: '123' }, 1000, false);
		await meterAI(db, { kind: 'ai_chat', guildId: null }, 500, true);
		const rows = await usageByServer(db, 0, 2 ** 31);
		const g = rows.find((r) => r.guildId === '123')!;
		const dm = rows.find((r) => r.guildId === 'dm')!;
		expect(g.costMicros).toBe(11_000);
		expect(g.estimatedEvents).toBe(0);
		expect(dm.estimatedEvents).toBe(1);
	});

	it('never throws: no database, a broken database, a bad kind', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await expect(
			meterAI(null, { kind: 'ai_chat', guildId: '1' }, 1, false)
		).resolves.toBeUndefined();
		const broken = {
			prepare() {
				throw new Error('D1 down');
			},
		};
		await expect(
			meterAI(broken, { kind: 'ai_chat', guildId: '1' }, 1, false)
		).resolves.toBeUndefined();
		const rejecting = {
			prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error('busy')) }) }),
		};
		await expect(meterAI(rejecting, { kind: 'ai_image' }, NaN, false)).resolves.toBeUndefined();
		await expect(meterAI({}, { kind: 'nope' as any }, 1, false)).resolves.toBeUndefined();
		warn.mockRestore();
	});

	it('never gates: AI use with the switch off and the cap spent still records and is never consulted', async () => {
		const db = usageDb();
		await setUsageAccount(db, '7', { enabled: false, capMicros: 0 });
		await meterAI(db, { kind: 'ai_chat', guildId: '7' }, 10_000, false);
		// The gate only matters to gated kinds; recording AI use did not need it.
		expect(await canUseHosted(db, '7')).toEqual({ ok: false, reason: 'not_enabled' });
		expect((await usageByServer(db, 0, 2 ** 31)).length).toBe(1);
		expect((await getAllUsageAccounts(db)).get('7')).toEqual({ enabled: false, capMicros: 0 });
	});

	it('recordUsage stores price = cost plus 20%, rounded up', async () => {
		const db = usageDb();
		const r = await recordUsage(db, { guildId: '1', kind: 'transcription', quantity: 1 });
		expect(r).toEqual({ costMicros: 500, priceMicros: 600 });
	});
});
