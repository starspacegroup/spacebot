-- /wordguess: someone sets a secret word, the channel guesses it and gets Wordle-style hints on
-- every guess. A built-in handled by src/lib/server/word-guess.ts, OFF until a server turns it on
-- from Commands. Anyone may run it. The word is typed in a private form, never as a command
-- option (Discord shows a command's options to the whole channel).
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    created_by
) VALUES (
    '__built_in__', 'wordguess', 'Set a secret word for the channel to guess, with hints on every guess', 0, 1,
    '[{"name":"set","description":"Set a secret word for this channel (opens a private form)","type":1},{"name":"guess","description":"Guess the secret word","type":1,"options":[{"name":"word","description":"Your guess, the same length as the secret word","type":3,"required":true,"max_length":15}]},{"name":"board","description":"Show the guesses so far","type":1},{"name":"end","description":"End the game and reveal the word (whoever set it, or Manage Messages)","type":1}]',
    0, 0,
    'NONE', '{}',
    'action_only', NULL, NULL,
    'system'
);

CREATE TABLE IF NOT EXISTS word_guess_games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    setter_id TEXT NOT NULL,
    word TEXT NOT NULL,
    clue TEXT DEFAULT NULL,
    -- open | solved | ended | expired
    status TEXT NOT NULL DEFAULT 'open',
    winner_id TEXT DEFAULT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    ended_at DATETIME DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_word_guess_games_channel
    ON word_guess_games(guild_id, channel_id, status);

CREATE TABLE IF NOT EXISTS word_guess_guesses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    word TEXT NOT NULL,
    -- one char per letter: g right place, y elsewhere in the word, x not in the word
    pattern TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_word_guess_guesses_game ON word_guess_guesses(game_id, id);
