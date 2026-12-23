import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const enabled = vi.hoisted(() => ({ on: true }));
vi.mock('../lib/db/commands.js', () => ({
	getCommandByName: async () => (enabled.on ? { name: 'wordguess' } : null),
}));

import {
	GUESSES_PER_PLAYER,
	handleWordGuessCommand,
	handleWordGuessModal,
	normalizeWord,
	scoreGuess,
	summarize,
} from '../lib/server/word-guess.js';

const letters = fc.stringMatching(/^[a-e]{1,8}$/);
const pair = fc
	.integer({ min: 1, max: 8 })
	.chain((n) =>
		fc.tuple(
			fc.stringMatching(new RegExp(`^[a-e]{${n}}$`)),
			fc.stringMatching(new RegExp(`^[a-e]{${n}}$`))
		)
	);

describe('scoring a guess', () => {
	it('matches the known cases, repeated letters included', () => {
		expect(scoreGuess('crane', 'crane')).toBe('ggggg');
		expect(scoreGuess('crane', 'slate')).toBe('xxgxg');
		// both Ls in 'hello' are used, so both of 'llama's Ls are yellow
		expect(scoreGuess('hello', 'llama')).toBe('yyxxx');
		// a green takes its letter first: the b at 2 is green, so only one b is left for the b at 0
		expect(scoreGuess('abbey', 'babes')).toBe('yyggx');
		// the green L takes one copy, the first other L takes the second, the rest are grey
		expect(scoreGuess('hello', 'lllxx')).toBe('yxgxx');
	});

	it('is all green exactly when the guess is the word', () => {
		fc.assert(
			fc.property(pair, ([a, b]) => {
				expect(scoreGuess(a, b) === 'g'.repeat(a.length)).toBe(a === b);
			})
		);
	});

	it('never marks a letter more often than the word holds it', () => {
		fc.assert(
			fc.property(pair, ([secret, guess]) => {
				const marks = scoreGuess(secret, guess);
				for (const c of new Set(guess)) {
					let marked = 0;
					for (let i = 0; i < guess.length; i++)
						if (guess[i] === c && marks[i] !== 'x') marked++;
					const held = [...secret].filter((x) => x === c).length;
					expect(marked).toBeLessThanOrEqual(held);
				}
			})
		);
	});

	it('marks a letter grey only when the unmatched copies in the word run out', () => {
		fc.assert(
			fc.property(pair, ([secret, guess]) => {
				const marks = scoreGuess(secret, guess);
				for (const c of new Set(guess)) {
					const marked = [...guess].filter((x, i) => x === c && marks[i] !== 'x').length;
					const held = [...secret].filter((x) => x === c).length;
					const greys = [...guess].filter((x, i) => x === c && marks[i] === 'x').length;
					if (greys > 0) expect(marked).toBe(held);
				}
			})
		);
	});

	it('refuses a guess of the wrong length', () => {
		expect(() => scoreGuess('crane', 'cran')).toThrow();
		fc.assert(fc.property(letters, (w) => scoreGuess(w, w) === 'g'.repeat(w.length)));
	});
});

describe('words', () => {
	it('folds accents and case, and refuses anything but letters', () => {
		expect(normalizeWord('  Café ')).toBe('cafe');
		expect(normalizeWord('NAÏVE')).toBe('naive');
		for (const bad of ['two words', 'ab1', '', 'a-b', '😀', null, undefined])
			expect(normalizeWord(bad)).toBeNull();
	});
});

describe('what the channel knows', () => {
	it('keeps greens in place, lists yellows, and drops letters that are only grey', () => {
		const k = summarize(5, [
			{ word: 'slate', pattern: scoreGuess('crane', 'slate') },
			{ word: 'rocks', pattern: scoreGuess('crane', 'rocks') },
		]);
		expect(k.known).toBe('__a_e');
		expect(k.present).toEqual(['c', 'r']);
		expect(k.absent).toEqual(['k', 'l', 'o', 's', 't']);
	});

	it('does not call a letter absent because of one extra grey copy', () => {
		const k = summarize(5, [{ word: 'eerie', pattern: scoreGuess('crane', 'eerie') }]);
		expect(k.absent).not.toContain('e');
		expect(k.absent).toContain('i');
	});
});

const SCHEMA = readFileSync('migrations/0129_wordguess.sql', 'utf8').slice(
	readFileSync('migrations/0129_wordguess.sql', 'utf8').indexOf(
		'CREATE TABLE IF NOT EXISTS word_guess_games'
	)
);
const G = '100000000000000001';
const CH = '200000000000000001';
const user = (n: number) => `30000000000000000${n}`;

const slash = (who: number, sub: string, word?: string, extra: any = {}) => ({
	guild_id: G,
	channel_id: CH,
	member: { user: { id: user(who) }, permissions: '0', ...extra },
	data: {
		name: 'wordguess',
		options: [{ name: sub, ...(word ? { options: [{ name: 'word', value: word }] } : {}) }],
	},
});
const form = (who: number, word: string, clue = '') => ({
	guild_id: G,
	channel_id: CH,
	member: { user: { id: user(who) } },
	data: {
		custom_id: 'wordguess:set',
		components: [
			{ components: [{ custom_id: 'word', value: word }] },
			{ components: [{ custom_id: 'clue', value: clue }] },
		],
	},
});
const text = (r: any) => String(r.data?.content ?? '');

async function started(word = 'crane', clue = '') {
	const db = createSqliteD1(SCHEMA);
	const r: any = await handleWordGuessModal(form(1, word, clue), db);
	return { db, r };
}

describe('/wordguess', () => {
	beforeEach(() => {
		enabled.on = true;
	});

	it('opens a private form for the word, and announces the game without it', async () => {
		const db = createSqliteD1(SCHEMA);
		const modal: any = await handleWordGuessCommand(slash(1, 'set'), db);
		expect(modal.type).toBe(9);
		expect(modal.data.custom_id).toBe('wordguess:set');
		const { r } = await started('Crane', 'a bird or a machine');
		expect(r.data.flags).toBeUndefined();
		expect(text(r)).toContain('5 letters');
		expect(text(r)).toContain('a bird or a machine');
		expect(text(r).toLowerCase()).not.toContain('crane');
	});

	it('hints on every guess, and keeps what the channel knows', async () => {
		const { db } = await started();
		const r: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(text(r)).toContain('⬛⬛🟩⬛🟩');
		expect(text(r)).toContain('Known: `_ _ A _ E`');
		const r2: any = await handleWordGuessCommand(slash(3, 'guess', 'rocks'), db);
		expect(text(r2)).toContain('In the word, place unknown: C R');
		expect(text(r2)).toContain('Not in the word: K L O S T');
	});

	it('names the winner, reveals the word, and closes the game', async () => {
		const { db } = await started();
		await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		const win: any = await handleWordGuessCommand(slash(3, 'guess', 'CRANE'), db);
		expect(text(win)).toContain('🎉');
		expect(text(win)).toContain('CRANE');
		expect(text(await handleWordGuessCommand(slash(2, 'guess', 'plane'), db))).toContain(
			'no word being guessed'
		);
	});

	it('turns away the setter, wrong lengths, non-words, repeats, and a sixth-plus guess', async () => {
		const { db } = await started();
		expect(text(await handleWordGuessCommand(slash(1, 'guess', 'slate'), db))).toContain(
			'can’t guess'
		);
		expect(text(await handleWordGuessCommand(slash(2, 'guess', 'sat'), db))).toContain(
			'5 letters'
		);
		expect(text(await handleWordGuessCommand(slash(2, 'guess', 'sl4te'), db))).toContain(
			'letters only'
		);
		await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(text(await handleWordGuessCommand(slash(3, 'guess', 'SLATE'), db))).toContain(
			'already guessed'
		);
		const tries = ['plane', 'adore', 'brine', 'stone', 'quiet', 'fjord'];
		let last = '';
		for (const w of tries.slice(0, GUESSES_PER_PLAYER))
			last = text(await handleWordGuessCommand(slash(2, 'guess', w), db));
		expect(last).toContain('used your');
	});

	it('allows one game per channel, and lets only the setter or a moderator end it', async () => {
		const { db } = await started();
		expect(text(await handleWordGuessCommand(slash(2, 'set'), db))).toContain('already a word');
		expect(text(await handleWordGuessModal(form(2, 'plane'), db))).toContain('first');
		expect(text(await handleWordGuessCommand(slash(2, 'end'), db))).toContain(
			'Only the person'
		);
		const mod: any = await handleWordGuessCommand(
			slash(2, 'end', undefined, { permissions: String(1 << 13) }),
			db
		);
		expect(text(mod)).toContain('The word was **CRANE**');
		const again = await started('plane');
		expect(text(again.r)).toContain('5 letters');
	});

	it('closes a game after its day and says what the word was', async () => {
		const { db } = await started();
		db.exec(`UPDATE word_guess_games SET expires_at = datetime('now', '-1 seconds')`);
		const r: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(text(r)).toContain('timed out. It was **CRANE**');
	});

	it('shows the board, and refuses a bad word in the form or when switched off', async () => {
		const { db } = await started();
		await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		const board: any = await handleWordGuessCommand(slash(3, 'board'), db);
		expect(text(board)).toContain('S L A T E');
		const fresh = createSqliteD1(SCHEMA);
		expect(text(await handleWordGuessModal(form(1, 'hi'), fresh))).toContain('3-15 letters');
		expect(text(await handleWordGuessModal(form(1, 'two words'), fresh))).toContain('a-z only');
		enabled.on = false;
		expect(text(await handleWordGuessCommand(slash(2, 'guess', 'slate'), db))).toContain(
			'not turned on'
		);
		expect(text(await handleWordGuessModal(form(1, 'crane'), fresh))).toContain(
			'not turned on'
		);
	});
});
