# Word guess

`/wordguess` lets someone set a secret word that the channel tries to guess. Every guess comes back
with hints, the way Wordle's do. It is **off until a server turns it on** from **Commands**. Anyone
may run it.

## The round

1. `/wordguess set` opens a **private form**: the word (3-15 letters) and an optional clue. The word
   goes in a form, not a command option, because Discord shows a command's options to the whole
   channel. The channel sees only the length and the clue.
2. Anyone but the setter plays with `/wordguess guess word:`. A guess has the same length as the
   secret and letters only (accents are folded, case ignored).
3. Each guess is scored and posted:
   🟩 right letter, right place · 🟨 in the word, somewhere else · ⬛ not in the word.
   A repeated letter is marked no more times than the word holds it. Under the scores the reply
   says what the channel knows so far: the word with the placed letters filled in, letters that
   are in the word but not placed, and letters that are not in it.
4. Whoever guesses it wins. The word is revealed with the whole board.

`/wordguess board` shows the guesses so far. `/wordguess end` gives up and reveals the word: the
setter can run it, or anyone with Manage Messages.

## Limits

- One game per channel at a time.
- Six guesses each. A word someone already guessed is refused (and shows who, and the result).
- The setter cannot guess.
- A game closes after 24 hours. It is checked when someone next uses the command, which says what
  the word was.
- Words are not checked against a dictionary, so names and invented words work. A guess must be the
  right length and letters only, nothing else.

## Code

`src/lib/server/word-guess.ts`. The scoring (`scoreGuess`) and the summary (`summarize`) are pure and
property-tested. Wired in `src/routes/api/discord/interactions/+server.ts`: the command, and the form
(`wordguess:set`, a modal submit). Migration `0129_wordguess.sql`: the built-in command and the tables
`word_guess_games` and `word_guess_guesses` (removed with the server). Tests:
`src/tests/word-guess.test.ts`.

Not yet: a per-server guess limit or time, hint tokens (reveal a letter for a price), a streak
board, and a dictionary check as an option.
