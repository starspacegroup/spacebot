-- /wordguess: private guesses. By default every guess is public (the channel sees the guess and
-- its hints). A server can make private the default, and can let whoever sets a word pick for
-- that game. Private means a guess and its hints go only to the person who made it.
CREATE TABLE IF NOT EXISTS word_guess_settings (
    guild_id TEXT PRIMARY KEY,
    -- 1: new games start with private guesses
    default_private INTEGER NOT NULL DEFAULT 0,
    -- 1: the person who sets a word may choose public or private for that game
    setter_can_choose INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Fixed when the game starts, so a settings change never alters a game in progress.
ALTER TABLE word_guess_games ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
