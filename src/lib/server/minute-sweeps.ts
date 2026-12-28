/**
 * The work behind the two minute jobs, `sweep_quorum` and `sweep_game`.
 *
 * Both callers must use these: the scheduler's workflow operations (what production runs) and
 * `POST /api/cron` (a manual trigger). A sweep added to only one of them does not run on a
 * schedule, so add it here.
 */
import { createDiscordRestClient } from '$lib/discord/rest-client.js';
import { drainRenames } from '$lib/automation/channel-rename.js';
import { restRenameIO } from '$lib/automation/channel-rename-rest.js';
import { sweepVoiceChat } from '$lib/server/clearchat-command.js';
import { sweepContracts } from '$lib/server/contract-service.js';
import { sweepGame } from '$lib/server/game.js';
import { sweepListingJoins } from '$lib/server/listing-stats.js';
import { sweepQuorum } from '$lib/server/quorum.js';
import { sweepAllReleases } from '$lib/server/release-service.js';
import { sweepShiritori } from '$lib/server/shiritori-game.js';
import { runVoiceTokens } from '$lib/server/token-announce.js';
import { sweepVoteDisconnects } from '$lib/server/vote-disconnect.js';
import { sweepWordGuess } from '$lib/server/word-guess.js';

const failed = (err: any) => ({ error: String(err?.message ?? err) });

/** Quorum first. Each later sweep fails on its own, because Quorum closes questions. */
export async function runQuorumSweeps(db: any, botToken: string, origin: string) {
	const result = await sweepQuorum(db, botToken);
	const rest = createDiscordRestClient(botToken);
	const voteDisconnect = await sweepVoteDisconnects(db, rest).catch(failed);
	const contracts = await sweepContracts({ db, rest, origin }).catch(failed);
	const wordGuess = await sweepWordGuess(db, rest).catch(failed);
	const listingJoins = await sweepListingJoins(db, botToken).catch(failed);
	return { ...result, voteDisconnect, contracts, wordGuess, listingJoins };
}

/** Game first. Each later sweep fails on its own, because the Game sweep lifts mutes. */
export async function runGameSweeps(db: any, botToken: string, origin: string) {
	const game = await sweepGame(db, botToken);
	const rest = createDiscordRestClient(botToken);
	const shiritori = await sweepShiritori(db, rest).catch(failed);
	// A channel just switched on gets its one cleanup.
	const voiceChat = await sweepVoiceChat(db, botToken).catch(failed);
	// Renames Discord would not take yet go out when allowed. A big voice sweep has used most of
	// this run's request budget: renames wait for the next minute.
	const renames =
		(voiceChat as any)?.swept > 0
			? { skipped: 'voice sweep ran' }
			: await drainRenames(db, (guildId) => restRenameIO(botToken, guildId), 3).catch(failed);
	// Everyone in a voice channel earns toward their voice token rules.
	const tokens = await runVoiceTokens(db, botToken).catch(failed);
	// Release Rooms: anyone sitting in a gated room who no longer belongs there is removed.
	const releases = await sweepAllReleases({ db, rest, origin }).catch(failed);
	return { ...game, shiritori, voiceChat, renames, tokens, releases };
}
