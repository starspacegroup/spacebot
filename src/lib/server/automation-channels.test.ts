import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { failureKind, repeatsChannelWarning } from '$lib/automation/failure-reason.js';
import { getGuildChannels } from '$lib/db/guild-channels.js';
import { configuredChannelIds, findMissingChannels } from './automation-channels.js';

vi.mock('$lib/db/guild-channels.js', () => ({ getGuildChannels: vi.fn() }));

const GUILD = '100000000000000000';
const HERE = '200000000000000000';
const THREAD = '300000000000000000';
const DELETED = '400000000000000000';
const ELSEWHERE = '500000000000000000';
const HIDDEN = '600000000000000000';

const fetchImpl = vi.fn(async (url: any) => {
	const id = String(url).split('/').pop();
	if (id === THREAD) return Response.json({ guild_id: GUILD });
	if (id === ELSEWHERE) return Response.json({ guild_id: '999999999999999999' });
	if (id === HIDDEN) return new Response('{}', { status: 403 });
	return new Response('{}', { status: 404 });
});

const run = (action_config: any) =>
	findMissingChannels({}, 'token', GUILD, [{ id: 1, action_config }], fetchImpl as any);

beforeEach(() => {
	fetchImpl.mockClear();
	vi.mocked(getGuildChannels).mockResolvedValue([{ channelId: HERE } as any]);
});

describe('configuredChannelIds', () => {
	it('reads stacked actions, lists and ignores the trigger channel', () => {
		expect(
			configuredChannelIds({
				channel_id: DELETED,
				actions: [
					{ config: { channel_id: HERE } },
					{ config: { channel_ids: `${THREAD},${ELSEWHERE}` } },
					{ config: { channel_source: 'trigger', channel_id: HIDDEN } },
				],
			})
		).toEqual([HERE, THREAD, ELSEWHERE]);
		expect(configuredChannelIds({ channel_ids: 'ALL', channel_id: '{channel.id}' })).toEqual(
			[]
		);
	});
});

describe('findMissingChannels', () => {
	it('flags deleted and foreign channels only', async () => {
		const ids = [HERE, THREAD, DELETED, ELSEWHERE, HIDDEN];
		expect(await run({ channel_ids: ids })).toEqual({ 1: [DELETED, ELSEWHERE] });
	});

	it('flags nothing when Discord cannot be reached', async () => {
		fetchImpl.mockRejectedValueOnce(new Error('down'));
		expect(await run({ channel_id: DELETED })).toEqual({});
	});

	it('never flags a channel in the directory, whatever the configuration', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom(HERE, THREAD, DELETED, ELSEWHERE, HIDDEN)),
				async (ids) => {
					const found = (await run({ channel_ids: ids }))[1] ?? [];
					expect(found.every((id) => (ids as string[]).includes(id))).toBe(true);
					expect(found).not.toContain(HERE);
					expect(found).not.toContain(THREAD);
					expect(found.includes(DELETED)).toBe(ids.includes(DELETED));
				}
			)
		);
	});
});

describe('failureKind', () => {
	it('names the known causes', () => {
		expect(failureKind('Channel not found')).toBe('channelGone');
		expect(failureKind('Missing Access')).toBe('noAccess');
		expect(failureKind('Missing Permissions')).toBe('noPermission');
		expect(failureKind('Something else')).toBeNull();
		expect(failureKind(null)).toBeNull();
	});
});

describe('repeatsChannelWarning', () => {
	it('hides only the reason the warning already states', () => {
		expect(repeatsChannelWarning('Channel not found', true)).toBe(true);
		expect(repeatsChannelWarning('Channel not found', false)).toBe(false);
		expect(repeatsChannelWarning('Missing Permissions', true)).toBe(false);
	});
});
