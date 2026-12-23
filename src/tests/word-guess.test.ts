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
	getWordGuessSettings,
	handleWordGuessCommand,
	handleWordGuessModal,
	normalizeWord,
	parseVisibility,
	resolvePrivate,
	saveWordGuessSettings,
	sweepWordGuess,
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

const SCHEMA =
	readFileSync('migrations/0129_wordguess.sql', 'utf8').slice(
		readFileSync('migrations/0129_wordguess.sql', 'utf8').indexOf(
			'CREATE TABLE IF NOT EXISTS word_guess_games'
		)
	) + readFileSync('migrations/0132_wordguess_private.sql', 'utf8');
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
const form = (who: number, word: string, clue = '', priv?: string) => ({
	guild_id: G,
	channel_id: CH,
	member: { user: { id: user(who) } },
	data: {
		custom_id: 'wordguess:set',
		components: [
			{ components: [{ custom_id: 'word', value: word }] },
			{ components: [{ custom_id: 'clue', value: clue }] },
			...(priv === undefined
				? []
				: [{ components: [{ custom_id: 'private', value: priv }] }]),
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

describe('private guesses', () => {
	beforeEach(() => {
		enabled.on = true;
	});
	const PRIV = 64;

	it('is public unless the server says otherwise, and the form has no choice by default', async () => {
		const db = createSqliteD1(SCHEMA);
		expect(await getWordGuessSettings(db, G)).toEqual({
			defaultPrivate: false,
			setterCanChoose: false,
		});
		const modal: any = await handleWordGuessCommand(slash(1, 'set'), db);
		expect(modal.data.components).toHaveLength(2);
		// a setter's "yes" is ignored when the server has not allowed a choice
		const r: any = await handleWordGuessModal(form(1, 'crane', '', 'yes'), db);
		expect(text(r)).not.toContain('private');
		const g: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(g.data.flags).toBeUndefined();
	});

	it('keeps each guess and its hints to the guesser when the server default is private', async () => {
		const db = createSqliteD1(SCHEMA);
		await saveWordGuessSettings(db, G, { defaultPrivate: true, setterCanChoose: false });
		const r: any = await handleWordGuessModal(form(1, 'crane'), db);
		expect(text(r)).toContain('private');
		const a: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(a.data.flags).toBe(PRIV);
		expect(text(a)).toContain('⬛⬛🟩⬛🟩');
		// the next player sees only their own hints, and may repeat the same word
		const b: any = await handleWordGuessCommand(slash(3, 'guess', 'rocks'), db);
		expect(b.data.flags).toBe(PRIV);
		expect(text(b)).not.toContain('S L A T E');
		expect(text(b)).not.toContain('<@' + user(2));
		const dupOther: any = await handleWordGuessCommand(slash(3, 'guess', 'slate'), db);
		expect(text(dupOther)).toContain('⬛⬛🟩⬛🟩');
		const dupSelf: any = await handleWordGuessCommand(slash(3, 'guess', 'slate'), db);
		expect(text(dupSelf)).toContain('You already guessed');
	});

	it('shows the board privately and only to its owner, and wins in public without the board', async () => {
		const db = createSqliteD1(SCHEMA);
		await saveWordGuessSettings(db, G, { defaultPrivate: true, setterCanChoose: false });
		await handleWordGuessModal(form(1, 'crane'), db);
		await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		await handleWordGuessCommand(slash(3, 'guess', 'rocks'), db);
		const board: any = await handleWordGuessCommand(slash(3, 'board'), db);
		expect(board.data.flags).toBe(PRIV);
		expect(text(board)).toContain('R O C K S');
		expect(text(board)).not.toContain('S L A T E');
		expect(text(board)).toContain('2 so far, from 2 players');
		const win: any = await handleWordGuessCommand(slash(2, 'guess', 'crane'), db);
		expect(win.data.flags).toBeUndefined();
		expect(text(win)).toContain('CRANE');
		expect(text(win)).not.toContain('R O C K S');
		expect(text(win)).not.toContain('🟩🟩🟩🟩🟩\n');
	});

	it('lets the setter pick when the server allows it, and the default applies when they leave it blank', async () => {
		const db = createSqliteD1(SCHEMA);
		await saveWordGuessSettings(db, G, { defaultPrivate: false, setterCanChoose: true });
		const modal: any = await handleWordGuessCommand(slash(1, 'set'), db);
		const ids = modal.data.components.map((r: any) => r.components[0].custom_id);
		expect(ids).toEqual(['word', 'clue', 'private']);
		const label = modal.data.components[2].components[0].label;
		expect(label.length).toBeLessThanOrEqual(45);
		const r: any = await handleWordGuessModal(form(1, 'crane', '', 'Yes'), db);
		expect(text(r)).toContain('private');
		const g: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(g.data.flags).toBe(PRIV);
		await handleWordGuessCommand(slash(1, 'end'), db);
		const r2: any = await handleWordGuessModal(form(1, 'plane', '', ''), db);
		expect(text(r2)).not.toContain('private');
		await handleWordGuessCommand(slash(1, 'end'), db);
		// the server default can be the other way, and the setter can still pick public
		await saveWordGuessSettings(db, G, { defaultPrivate: true, setterCanChoose: true });
		const r3: any = await handleWordGuessModal(form(1, 'plane', '', 'no'), db);
		expect(text(r3)).not.toContain('private');
	});

	it('does not change a game in progress when settings change', async () => {
		const db = createSqliteD1(SCHEMA);
		await handleWordGuessModal(form(1, 'crane'), db);
		await saveWordGuessSettings(db, G, { defaultPrivate: true, setterCanChoose: true });
		const g: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(g.data.flags).toBeUndefined();
	});

	it('reads what a setter typed, and resolves it against the server rules (property)', () => {
		expect(parseVisibility('Yes')).toBe(true);
		expect(parseVisibility(' private ')).toBe(true);
		expect(parseVisibility('no')).toBe(false);
		expect(parseVisibility('Public')).toBe(false);
		expect(parseVisibility('')).toBeNull();
		expect(parseVisibility('maybe')).toBeNull();
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				fc.constantFrom(true, false, null),
				(defaultPrivate, setterCanChoose, pick) => {
					const out = resolvePrivate({ defaultPrivate, setterCanChoose }, pick);
					// no choice allowed: always the default. Choice allowed: the pick wins when there is one.
					if (!setterCanChoose || pick === null) expect(out).toBe(defaultPrivate);
					else expect(out).toBe(pick);
				}
			)
		);
	});
});

describe('the timeout sweep', () => {
	beforeEach(() => {
		enabled.on = true;
	});
	const fake = () => {
		const sent: any[] = [];
		return {
			sent,
			channels: { send: async (ch: string, body: any) => void sent.push({ ch, body }) },
		};
	};
	const at = (min: number) => new Date(Date.UTC(2026, 11, 21, 10, min, 0));
	const expiresAt = (db: any, min: number) =>
		db.exec(
			`UPDATE word_guess_games SET expires_at = '2026-12-21 10:${String(min).padStart(2, '0')}:00'`
		);

	it('reveals the word of a game that ran out of time, once', async () => {
		const { db } = await started();
		await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expiresAt(db, 5);
		const d = fake();
		const first = await sweepWordGuess(db, d, { now: at(15) });
		expect(first.closed).toBe(1);
		expect(d.sent).toHaveLength(1);
		expect(d.sent[0].ch).toBe(CH);
		expect(d.sent[0].body.content).toContain('**CRANE**');
		expect(d.sent[0].body.content).toContain('1 guess was made.');
		expect(d.sent[0].body.allowed_mentions).toEqual({ parse: [] });
		expect((await sweepWordGuess(db, d, { now: at(30) })).closed).toBe(0);
		expect(d.sent).toHaveLength(1);
		// the channel is free for a new word
		expect(text((await started('plane')).r)).toContain('5 letters');
	});

	it('waits for the next quarter hour, and leaves live games alone', async () => {
		const { db } = await started();
		const d = fake();
		expiresAt(db, 5);
		expect((await sweepWordGuess(db, d, { now: at(14) })).closed).toBe(0);
		expect(d.sent).toHaveLength(0);
		const live = (await started()).db;
		expiresAt(live, 50);
		expect((await sweepWordGuess(live, d, { now: at(30) })).closed).toBe(0);
		expect(d.sent).toHaveLength(0);
	});

	it('still acts when the run arrives late, not on the quarter hour', async () => {
		const { db } = await started();
		expiresAt(db, 5);
		const d = fake();
		expect((await sweepWordGuess(db, d, { now: at(23) })).closed).toBe(1);
		expect(d.sent).toHaveLength(1);
	});

	it('does not post for a game the command already closed and revealed', async () => {
		const { db } = await started();
		db.exec(`UPDATE word_guess_games SET expires_at = datetime('now', '-1 seconds')`);
		const r: any = await handleWordGuessCommand(slash(2, 'guess', 'slate'), db);
		expect(text(r)).toContain('timed out. It was **CRANE**');
		const d = fake();
		expect((await sweepWordGuess(db, d, { force: true })).closed).toBe(0);
		expect(d.sent).toHaveLength(0);
	});

	it('still closes the game when the post fails', async () => {
		const { db } = await started();
		db.exec(`UPDATE word_guess_games SET expires_at = datetime('now', '-1 seconds')`);
		const bad = {
			channels: {
				send: async () => {
					throw new Error('403');
				},
			},
		};
		const out = await sweepWordGuess(db, bad, { force: true });
		expect(out).toMatchObject({ closed: 1, failed: 1 });
	});
});
