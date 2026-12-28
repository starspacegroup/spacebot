/**
 * Production runs the minute sweeps through the scheduler's workflow operations. A sweep wired
 * only into /api/cron never runs, so these check the operations themselves.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { executeWorkflowOperation } from '$lib/server/superadmin-workflow-operations.js';

const calls = vi.hoisted(() => [] as string[]);
const spy = vi.hoisted(() => (name: string) => async () => {
	calls.push(name);
	return {};
});

vi.mock('$lib/server/quorum.js', async (o) => ({ ...(await o()), sweepQuorum: spy('quorum') }));
vi.mock('$lib/server/vote-disconnect.js', async (o) => ({
	...(await o()),
	sweepVoteDisconnects: spy('voteDisconnect'),
}));
vi.mock('$lib/server/contract-service.js', async (o) => ({
	...(await o()),
	sweepContracts: spy('contracts'),
}));
vi.mock('$lib/server/word-guess.js', async (o) => ({
	...(await o()),
	sweepWordGuess: spy('wordGuess'),
}));
vi.mock('$lib/server/listing-stats.js', async (o) => ({
	...(await o()),
	sweepListingJoins: spy('listingJoins'),
}));
vi.mock('$lib/server/game.js', async (o) => ({ ...(await o()), sweepGame: spy('game') }));
vi.mock('$lib/server/shiritori-game.js', async (o) => ({
	...(await o()),
	sweepShiritori: spy('shiritori'),
}));
vi.mock('$lib/server/clearchat-command.js', async (o) => ({
	...(await o()),
	sweepVoiceChat: spy('voiceChat'),
}));
vi.mock('$lib/automation/channel-rename.js', async (o) => ({
	...(await o()),
	drainRenames: spy('renames'),
}));
vi.mock('$lib/server/token-announce.js', async (o) => ({
	...(await o()),
	runVoiceTokens: spy('tokens'),
}));
vi.mock('$lib/server/release-service.js', async (o) => ({
	...(await o()),
	sweepAllReleases: spy('releases'),
}));

const ctx = { db: {}, botToken: 'bot', data: {}, platform: { env: {} } } as never;

describe('scheduled minute sweeps', () => {
	beforeEach(() => void (calls.length = 0));

	it('the quorum job runs every sweep that belongs to it', async () => {
		await executeWorkflowOperation('sweepQuorum', ctx);
		expect(calls).toEqual([
			'quorum',
			'voteDisconnect',
			'contracts',
			'wordGuess',
			'listingJoins',
		]);
	});

	it('the game job runs every sweep that belongs to it', async () => {
		await executeWorkflowOperation('sweepGame', ctx);
		expect(calls).toEqual(['game', 'shiritori', 'voiceChat', 'renames', 'tokens', 'releases']);
	});
});
