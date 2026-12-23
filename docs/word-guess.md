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

## Public or private guesses

By default every guess is **public**: the channel sees the guess, who made it, the squares, and
what the channel knows so far, so people can guess as a team.

A server can change this on the **Activity** admin page, in the Word Guess card:

- **Private guesses by default.** A guess and its hints go only to the guesser (a reply only they
  can see). The channel is told the game is private. Repeats count per player, so one player's
  words never show to another. `/wordguess board` shows only your own guesses, plus how many
  guesses and players there are. The winner and the word are still announced, without the board.
- **Let whoever sets the word choose.** The form for a new word then asks "Private guesses? (yes
  or no)". Blank uses the server default. Without this switch the form has no such question and
  the server default always applies.

A game keeps the choice it started with. Changing the settings affects the next word.
Settings are in `word_guess_settings` (migration `0132_wordguess_private.sql`); the choice for a
game is `word_guess_games.private`.

## Limits

- One game per channel at a time.
- Six guesses each. A word someone already guessed is refused (and shows who, and the result).
- The setter cannot guess.
- A game closes after 24 hours. Just after the next quarter hour (:00, :15, :30, :45) the minute
  quorum sweep posts "Time ran out… It was X" in the channel. If a sweep is missed, the next
  use of the command closes the game and says what the word was. Whichever closes the game
  first is the one that tells the channel, so the word is never posted twice.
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

The scheduled sweeps live in `src/lib/server/minute-sweeps.ts`. The scheduler and
`POST /api/cron` both call it, so add a new minute sweep there.
