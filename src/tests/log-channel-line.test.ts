import { describe, it, expect } from 'vitest';
import { channelLogLine } from '../lib/discord/log-channel-line.js';

const base = { channel_name: 'Passenger Rooms', channel_id: '123' };

describe('channelLogLine', () => {
	it('keeps the name and id as text once a channel is deleted, with no dead mention', () => {
		const line = channelLogLine({ ...base, event_type: 'CHANNEL_DELETE' }, { type: 2 });
		expect(line).toContain('#Passenger Rooms');
		expect(line).toContain('`123`');
		expect(line).toContain('voice');
		expect(line).not.toContain('<#');
	});

	it('does not mention a category, which never resolves', () => {
		const line = channelLogLine({ ...base, event_type: 'CHANNEL_CREATE' }, { type: 4 });
		expect(line).toContain('Passenger Rooms');
		expect(line).toContain('category');
		expect(line).not.toContain('<#');
		expect(line).not.toContain('#Passenger');
	});

	it('still links a live channel', () => {
		const line = channelLogLine({ ...base, event_type: 'CHANNEL_CREATE' }, { type: 0 });
		expect(line).toContain('<#123>');
	});

	it('copes with events that carry no details', () => {
		expect(channelLogLine({ ...base, event_type: 'MESSAGE_CREATE' }, null)).toContain('<#123>');
	});
});
