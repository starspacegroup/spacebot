import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { observancesAvailable } from '../lib/observances-access.js';

describe('observancesAvailable', () => {
	it('is on for *Space', () => {
		expect(observancesAvailable('1009583217948491928')).toBe(true);
	});

	it('is off for every other server and for junk', () => {
		fc.assert(
			fc.property(
				fc.oneof(fc.stringMatching(/^\d{17,20}$/), fc.string(), fc.constant(null)),
				(id) => {
					fc.pre(id !== '1009583217948491928');
					expect(observancesAvailable(id)).toBe(false);
				}
			)
		);
		expect(observancesAvailable(undefined)).toBe(false);
	});
});
