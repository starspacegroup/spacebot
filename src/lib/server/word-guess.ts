/**
 * /wordguess: someone sets a secret word, the channel guesses it, and every guess comes back with
 * Wordle-style hints: green (right letter, right place), yellow (in the word, elsewhere), grey
 * (not in the word), plus a running summary of what the channel knows.
 *
 * Off until a server turns it on from Commands. The word is typed into a private form (a modal),
 * never into a command option: Discord shows a command's options to the whole channel. The word
 * is not checked against a dictionary, so names and made-up words are fair game; guesses must be
 * letters and the same length. See docs/word-guess.md.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';

const EPHEMERAL = 64;
const RESPOND_MESSAGE = 4;
const RESPOND_MODAL = 9;
const MANAGE_MESSAGES = 1n << 13n;
const ADMINISTRATOR = 1n << 3n;
const NO_MENTIONS = { parse: [] as string[] };

export const MIN_LENGTH = 3;
export const MAX_LENGTH = 15;
/** Guesses each person gets per game. */
export const GUESSES_PER_PLAYER = 6;
/** A game left alone this long closes itself (checked when someone next uses the command). */
export const GAME_HOURS = 24;
const BOARD_ROWS = 15;

// ---------------------------------------------------------------------------
// Server settings: public or private guesses
// ---------------------------------------------------------------------------

export interface WordGuessSettings {
	/** New games start with private guesses. */
	defaultPrivate: boolean;
	/** Whoever sets a word may pick public or private for that game. */
	setterCanChoose: boolean;
}
export const SETTING_DEFAULTS: WordGuessSettings = {
	defaultPrivate: false,
	setterCanChoose: false,
};

export async function getWordGuessSettings(db: any, guildId: string): Promise<WordGuessSettings> {
	try {
		const row = (await db
			.prepare(
				'SELECT default_private, setter_can_choose FROM word_guess_settings WHERE guild_id = ?'
			)
			.bind(guildId)
			.first()) as { default_private: number; setter_can_choose: number } | null;
		return row
			? { defaultPrivate: !!row.default_private, setterCanChoose: !!row.setter_can_choose }
			: { ...SETTING_DEFAULTS };
	} catch (err: any) {
		log.error('[WordGuess] could not read settings:', err?.message || err);
		return { ...SETTING_DEFAULTS };
	}
}

export async function saveWordGuessSettings(db: any, guildId: string, s: WordGuessSettings) {
	await db
		.prepare(
			`INSERT INTO word_guess_settings (guild_id, default_private, setter_can_choose)
			 VALUES (?, ?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET default_private = excluded.default_private,
			   setter_can_choose = excluded.setter_can_choose, updated_at = datetime('now')`
		)
		.bind(guildId, s.defaultPrivate ? 1 : 0, s.setterCanChoose ? 1 : 0)
		.run();
}

/**
 * What the setter typed for "private guesses?". `yes`/`private` is private, `no`/`public` is
 * public, blank or anything else is "use the server's default" (null).
 */
export function parseVisibility(input: unknown): boolean | null {
	const v = String(input ?? '')
		.trim()
		.toLowerCase();
	if (/^(y|yes|true|private|p)\b/.test(v)) return true;
	if (/^(n|no|false|public|everyone|e)\b/.test(v)) return false;
	return null;
}

/** Whether a new game is private: the setter's pick if the server allows one, else the default. */
export function resolvePrivate(settings: WordGuessSettings, pick: boolean | null): boolean {
	return settings.setterCanChoose && pick !== null ? pick : settings.defaultPrivate;
}

// ---------------------------------------------------------------------------
// The rules, pure
// ---------------------------------------------------------------------------

/** Lowercase letters a-z only (accents folded), or null if nothing usable is left or it is the wrong shape. */
export function normalizeWord(input: unknown): string | null {
	const raw = String(input ?? '')
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.trim();
	if (!/^[a-z]+$/.test(raw)) return null;
	return raw;
}

export type Mark = 'g' | 'y' | 'x';

/**
 * Score a guess against the secret, both the same length. Greens first, then yellows from the
 * letters the greens left over, so a repeated letter is never marked more times than the secret
 * holds it.
 */
export function scoreGuess(secret: string, guess: string): string {
	if (secret.length !== guess.length) throw new Error('length mismatch');
	const marks: Mark[] = Array(guess.length).fill('x');
	const left: Record<string, number> = {};
	for (let i = 0; i < secret.length; i++) {
		if (guess[i] === secret[i]) marks[i] = 'g';
		else left[secret[i]] = (left[secret[i]] ?? 0) + 1;
	}
	for (let i = 0; i < guess.length; i++) {
		if (marks[i] === 'g') continue;
		if ((left[guess[i]] ?? 0) > 0) {
			marks[i] = 'y';
			left[guess[i]] -= 1;
		}
	}
	return marks.join('');
}

const SQUARE: Record<string, string> = { g: '🟩', y: '🟨', x: '⬛' };
export const squares = (pattern: string) => [...pattern].map((m) => SQUARE[m]).join('');

export interface Knowledge {
	/** The word with the letters known in place and `_` elsewhere. */
	known: string;
	/** Letters known to be in the word but not yet placed. */
	present: string[];
	/** Letters that are not in the word. */
	absent: string[];
}

/** What a set of scored guesses has told the channel so far. */
export function summarize(
	length: number,
	guesses: Array<{ word: string; pattern: string }>
): Knowledge {
	const known: string[] = Array(length).fill('_');
	const inWord = new Set<string>();
	const out = new Set<string>();
	for (const { word, pattern } of guesses) {
		for (let i = 0; i < word.length; i++) {
			if (pattern[i] === 'g') {
				known[i] = word[i];
				inWord.add(word[i]);
			} else if (pattern[i] === 'y') inWord.add(word[i]);
		}
	}
	// A letter marked grey is out only if no guess showed it in the word (a grey can also mean
	// "you used it too many times").
	for (const { word, pattern } of guesses)
		for (let i = 0; i < word.length; i++)
			if (pattern[i] === 'x' && !inWord.has(word[i])) out.add(word[i]);
	const placed = new Set(known.filter((c) => c !== '_'));
	return {
		known: known.join(''),
		present: [...inWord].filter((c) => !placed.has(c)).sort(),
		absent: [...out].sort(),
	};
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

interface Game {
	id: number;
	guild_id: string;
	channel_id: string;
	setter_id: string;
	word: string;
	clue: string | null;
	private?: number;
	status: string;
	winner_id: string | null;
	expires_at: string;
}
interface Guess {
	user_id: string;
	word: string;
	pattern: string;
}

const stamp = (value: string) => new Date(value.replace(' ', 'T') + 'Z').getTime();

/** The channel's open game. One that ran out of time is closed here and returned as `timedOut`. */
async function openGame(db: any, guildId: string, channelId: string) {
	const game: Game | null =
		(await db
			.prepare(
				`SELECT * FROM word_guess_games WHERE guild_id = ? AND channel_id = ? AND status = 'open'
				 ORDER BY id DESC LIMIT 1`
			)
			.bind(guildId, channelId)
			.first()) ?? null;
	if (game && stamp(game.expires_at) <= Date.now()) {
		await close(db, game.id, 'expired', null);
		return { game: null, timedOut: game };
	}
	return { game, timedOut: null };
}

async function close(db: any, id: number, status: string, winnerId: string | null) {
	const res = await db
		.prepare(
			`UPDATE word_guess_games SET status = ?, winner_id = ?, ended_at = CURRENT_TIMESTAMP
			 WHERE id = ? AND status = 'open'`
		)
		.bind(status, winnerId, id)
		.run();
	return (res?.meta?.changes ?? 0) > 0;
}

async function guessesOf(db: any, gameId: number): Promise<Guess[]> {
	const { results } = await db
		.prepare(
			'SELECT user_id, word, pattern FROM word_guess_guesses WHERE game_id = ? ORDER BY id'
		)
		.bind(gameId)
		.all();
	return (results || []) as Guess[];
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const say = (content: string) => ({
	type: RESPOND_MESSAGE,
	data: { content, flags: EPHEMERAL, allowed_mentions: NO_MENTIONS },
});
const announce = (content: string) => ({
	type: RESPOND_MESSAGE,
	data: { content, allowed_mentions: NO_MENTIONS },
});

const spaced = (word: string) => [...word.toUpperCase()].join(' ');

function knowledgeLines(length: number, guesses: Guess[]) {
	const k = summarize(length, guesses);
	const lines = [`Known: \`${spaced(k.known)}\``];
	if (k.present.length)
		lines.push(
			`In the word, place unknown: ${k.present.map((c) => c.toUpperCase()).join(' ')}`
		);
	if (k.absent.length)
		lines.push(`Not in the word: ${k.absent.map((c) => c.toUpperCase()).join(' ')}`);
	return lines;
}

function boardLines(guesses: Guess[]) {
	const shown = guesses.slice(-BOARD_ROWS);
	const lines = shown.map((g) => `${squares(g.pattern)} \`${spaced(g.word)}\` <@${g.user_id}>`);
	if (guesses.length > shown.length)
		lines.unshift(`…${guesses.length - shown.length} earlier guesses`);
	return lines;
}

function intro(game: Game) {
	const clue = game.clue ? `\nClue: *${game.clue}*` : '';
	return (
		`🔤 <@${game.setter_id}> set a secret word of **${game.word.length} letters**.${clue}\n` +
		`\`${spaced('_'.repeat(game.word.length))}\`\n` +
		`Guess with \`/wordguess guess\`. Every guess shows 🟩 right letter, right place · 🟨 in the word, elsewhere · ⬛ not in the word. ` +
		(game.private ? `Guesses are **private**: only you see your own guesses and hints. ` : '') +
		`${GUESSES_PER_PLAYER} guesses each, and the game ends in ${GAME_HOURS} hours.`
	);
}

/** How often the sweep may post: it runs from the minute job but acts on the quarter hour. */
export const SWEEP_EVERY_MINUTES = 15;
const SWEEP_BATCH = 25;

/**
 * Close games that ran out of time and tell the channel the word. Nothing else posts when a game
 * times out, so without this the word stays hidden until someone next uses the command. A game
 * the command already closed (and revealed) is skipped: only the sweep that closes a game posts.
 * Acts on what was due at the last quarter hour; `force` takes everything due now (tests).
 */
export async function sweepWordGuess(
	db: any,
	discord: any,
	opts: { now?: Date; force?: boolean } = {}
) {
	const summary = { closed: 0, failed: 0 };
	if (!db) return summary;
	const now = (opts.now ?? new Date()).getTime();
	const step = SWEEP_EVERY_MINUTES * 60_000;
	// Only games that were due at the last quarter hour, so a run that arrives late still acts.
	const cut = new Date(opts.force ? now : now - (now % step))
		.toISOString()
		.slice(0, 19)
		.replace('T', ' ');
	const { results } = await db
		.prepare(
			`SELECT * FROM word_guess_games WHERE status = 'open' AND expires_at <= ?
			 ORDER BY id LIMIT ?`
		)
		.bind(cut, SWEEP_BATCH)
		.all();
	for (const game of (results || []) as Game[]) {
		if (!(await close(db, game.id, 'expired', null))) continue;
		summary.closed += 1;
		const count = (await guessesOf(db, game.id)).length;
		try {
			await discord?.channels.send(game.channel_id, {
				content: `🔤 Time ran out on <@${game.setter_id}>’s word. It was **${game.word.toUpperCase()}**. ${count === 1 ? '1 guess was' : `${count} guesses were`} made.`,
				allowed_mentions: NO_MENTIONS,
			});
		} catch (err: any) {
			summary.failed += 1;
			log.warn(`[WordGuess] Could not post the reveal for game ${game.id}: ${err?.message}`);
		}
	}
	return summary;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

const userOf = (body: any) => String(body.member?.user?.id ?? body.user?.id ?? '');

function canEnd(body: any, game: Game) {
	if (userOf(body) === game.setter_id) return true;
	try {
		const bits = BigInt(String(body.member?.permissions ?? '0'));
		return (bits & MANAGE_MESSAGES) !== 0n || (bits & ADMINISTRATOR) !== 0n;
	} catch {
		return false;
	}
}

export async function handleWordGuessCommand(body: any, db: any) {
	const guildId = body.guild_id;
	const channelId = body.channel_id;
	if (!guildId || !channelId) return say('/wordguess only works inside a server.');
	if (!db) return say('The database is not available right now.');
	if (!(await getCommandByName(db, 'wordguess', guildId)))
		return say('/wordguess is not turned on in this server.');

	const sub = (body.data?.options ?? [])[0];
	const userId = userOf(body);
	if (!sub || !userId) return say('Pick set, guess, board or end.');

	const { game, timedOut } = await openGame(db, guildId, channelId);
	const timedOutNote = timedOut
		? `The last word timed out. It was **${timedOut.word.toUpperCase()}**.\n`
		: '';

	if (sub.name === 'set') {
		if (game)
			return say(
				'There is already a word being guessed in this channel. Use `/wordguess board`.'
			);
		const settings = await getWordGuessSettings(db, guildId);
		const choice = settings.setterCanChoose
			? [
					{
						type: 1,
						components: [
							{
								type: 4,
								custom_id: 'private',
								label: 'Private guesses? (yes or no)',
								placeholder: `Blank: ${settings.defaultPrivate ? 'private' : 'public'}, this server's default`,
								style: 1,
								max_length: 10,
								required: false,
							},
						],
					},
				]
			: [];
		return {
			type: RESPOND_MODAL,
			data: {
				custom_id: 'wordguess:set',
				title: 'Set a secret word',
				components: [
					{
						type: 1,
						components: [
							{
								type: 4,
								custom_id: 'word',
								label: `The word (${MIN_LENGTH}-${MAX_LENGTH} letters, only you will see it)`,
								style: 1,
								min_length: MIN_LENGTH,
								max_length: MAX_LENGTH,
								required: true,
							},
						],
					},
					{
						type: 1,
						components: [
							{
								type: 4,
								custom_id: 'clue',
								label: 'A clue to show everyone (optional)',
								style: 1,
								max_length: 100,
								required: false,
							},
						],
					},
					...choice,
				],
			},
		};
	}

	if (!game)
		return say(
			`${timedOutNote}There is no word being guessed here. Start one with \`/wordguess set\`.`
		);

	const guesses = await guessesOf(db, game.id);

	if (sub.name === 'board' && game.private) {
		const mine = guesses.filter((g) => g.user_id === userId);
		const lines = mine.length
			? [...boardLines(mine), '', ...knowledgeLines(game.word.length, mine)]
			: ['You have not guessed yet.'];
		const others = new Set(guesses.map((g) => g.user_id)).size;
		return say(
			`${intro(game)}\n\nYour guesses (${guesses.length} so far, from ${others} player${others === 1 ? '' : 's'}):\n${lines.join('\n')}`
		);
	}

	if (sub.name === 'board') {
		const lines = guesses.length
			? [...boardLines(guesses), '', ...knowledgeLines(game.word.length, guesses)]
			: ['No guesses yet.'];
		return announce(`${intro(game)}\n\n${lines.join('\n')}`);
	}

	if (sub.name === 'end') {
		if (!canEnd(body, game))
			return say(
				'Only the person who set the word, or someone with Manage Messages, can end it.'
			);
		if (!(await close(db, game.id, 'ended', null))) return say('That game has already ended.');
		return announce(
			`🔤 Game over. The word was **${game.word.toUpperCase()}**. ${guesses.length === 1 ? '1 guess was' : `${guesses.length} guesses were`} made.`
		);
	}

	if (sub.name === 'guess') {
		if (userId === game.setter_id) return say('You set the word, so you can’t guess it.');
		const word = normalizeWord(sub.options?.find((o: any) => o.name === 'word')?.value);
		if (!word) return say('A guess is letters only, one word.');
		if (word.length !== game.word.length)
			return say(`The word has ${game.word.length} letters. Yours has ${word.length}.`);
		const mine = guesses.filter((g) => g.user_id === userId).length;
		if (mine >= GUESSES_PER_PLAYER)
			return say(`You’ve used your ${GUESSES_PER_PLAYER} guesses. Others can keep going.`);
		// Private: a repeat only counts against the same person, so one player's guesses never leak.
		const dup = guesses.find((g) => g.word === word && (!game.private || g.user_id === userId));
		if (dup && game.private)
			return say(`You already guessed \`${spaced(word)}\`: ${squares(dup.pattern)}`);
		if (dup)
			return say(
				`\`${spaced(word)}\` was already guessed by <@${dup.user_id}>: ${squares(dup.pattern)}`
			);

		const pattern = scoreGuess(game.word, word);
		await db
			.prepare(
				'INSERT INTO word_guess_guesses (game_id, user_id, word, pattern) VALUES (?, ?, ?, ?)'
			)
			.bind(game.id, userId, word, pattern)
			.run();
		const all = [...guesses, { user_id: userId, word, pattern }];

		if (word === game.word) {
			if (!(await close(db, game.id, 'solved', userId)))
				return say('That game has already ended.');
			const players = new Set(all.map((g) => g.user_id)).size;
			return announce(
				`🎉 <@${userId}> got it: **${word.toUpperCase()}**, on guess ${mine + 1}!\n` +
					// A private game keeps its guesses private after it ends too.
					(game.private ? '' : `${boardLines(all).join('\n')}\n`) +
					`${all.length} guesses from ${players} player${players === 1 ? '' : 's'}. Thanks <@${game.setter_id}> for the word.`
			);
		}
		if (game.private) {
			const own = all.filter((g) => g.user_id === userId);
			return say(
				`${squares(pattern)} \`${spaced(word)}\` (guess ${mine + 1} of ${GUESSES_PER_PLAYER}, only you can see this)\n` +
					knowledgeLines(game.word.length, own).join('\n')
			);
		}
		return announce(
			`${squares(pattern)} \`${spaced(word)}\` — <@${userId}> (guess ${mine + 1} of ${GUESSES_PER_PLAYER})\n` +
				knowledgeLines(game.word.length, all).join('\n')
		);
	}

	return say('Pick set, guess, board or end.');
}

/** The private form from `/wordguess set`: opens the game and announces it, without the word. */
export async function handleWordGuessModal(body: any, db: any) {
	const guildId = body.guild_id;
	const channelId = body.channel_id;
	const setterId = userOf(body);
	if (!guildId || !channelId || !setterId || !db) return say('That form is not used any more.');
	if (!(await getCommandByName(db, 'wordguess', guildId)))
		return say('/wordguess is not turned on in this server.');

	const values: Record<string, string> = {};
	for (const row of body.data?.components ?? [])
		for (const c of row.components ?? []) values[String(c.custom_id)] = String(c.value ?? '');
	const word = normalizeWord(values.word);
	if (!word || word.length < MIN_LENGTH || word.length > MAX_LENGTH)
		return say(
			`The word must be ${MIN_LENGTH}-${MAX_LENGTH} letters, a-z only. Try \`/wordguess set\` again.`
		);
	const clue = values.clue?.trim().slice(0, 100) || null;
	const isPrivate = resolvePrivate(
		await getWordGuessSettings(db, guildId),
		parseVisibility(values.private)
	);

	const { game } = await openGame(db, guildId, channelId);
	if (game) return say('Someone started a word in this channel first. Use `/wordguess board`.');

	let id: number;
	try {
		const res = await db
			.prepare(
				`INSERT INTO word_guess_games (guild_id, channel_id, setter_id, word, clue, private, expires_at)
				 VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?))`
			)
			.bind(
				guildId,
				channelId,
				setterId,
				word,
				clue,
				isPrivate ? 1 : 0,
				`+${GAME_HOURS} hours`
			)
			.run();
		id = Number(res?.meta?.last_row_id);
	} catch (err: any) {
		log.error('[WordGuess] could not start a game:', err?.message || err);
		return say('Something went wrong. Try again.');
	}
	const created = (await db
		.prepare('SELECT * FROM word_guess_games WHERE id = ?')
		.bind(id)
		.first()) as Game;
	return announce(intro(created));
}
