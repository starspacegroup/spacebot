import { describe, expect, it } from 'vitest';
import { targetIsMember } from '../lib/members/target.js';

const ID = '123456789012345678';
describe('targetIsMember', () => {
	it('is true only for a person’s id on a member or moderation entry', () => {
		expect(targetIsMember({ event_type: 'MEMBER_BAN', target_id: ID })).toBe(true);
		expect(
			targetIsMember({ event_type: 'X', event_category: 'moderation', target_id: ID })
		).toBe(true);
		expect(targetIsMember({ event_type: 'CHANNEL_CREATE', target_id: ID })).toBe(false);
		expect(targetIsMember({ event_type: 'MEMBER_BAN', target_id: 'not-an-id' })).toBe(false);
		expect(targetIsMember({ event_type: 'MEMBER_BAN', target_id: null })).toBe(false);
	});
});
