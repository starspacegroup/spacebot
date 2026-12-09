-- Server tokens: a server owner names a token (Star, Coin, Karma...) and says what earns it.
-- See docs/tokens.md. Rules live in src/lib/tokens/engine.ts; saving and loading in src/lib/db/tokens.ts.

CREATE TABLE IF NOT EXISTS tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    plural TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    max_balance INTEGER,
    announce_channel_id TEXT,
    announce_mode TEXT NOT NULL DEFAULT 'off',
    milestones TEXT NOT NULL DEFAULT '[]',
    announce_text TEXT NOT NULL DEFAULT '',
    dm_member INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (guild_id, name)
);
CREATE INDEX IF NOT EXISTS idx_tokens_guild ON tokens(guild_id);

CREATE TABLE IF NOT EXISTS token_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    amount INTEGER NOT NULL,
    every INTEGER NOT NULL,
    cooldown_seconds INTEGER NOT NULL DEFAULT 0,
    daily_cap INTEGER,
    min_length INTEGER NOT NULL DEFAULT 0,
    skip_alone INTEGER NOT NULL DEFAULT 1,
    skip_muted INTEGER NOT NULL DEFAULT 1,
    channel_mode TEXT NOT NULL DEFAULT 'all',
    channel_ids TEXT NOT NULL DEFAULT '[]',
    excluded_role_ids TEXT NOT NULL DEFAULT '[]'
);
-- The earning paths ask "which rules of this kind does this server have on?"
CREATE INDEX IF NOT EXISTS idx_token_rules_guild_kind ON token_rules(guild_id, kind, enabled);
CREATE INDEX IF NOT EXISTS idx_token_rules_token ON token_rules(token_id);

CREATE TABLE IF NOT EXISTS token_balances (
    token_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    balance INTEGER NOT NULL DEFAULT 0,
    lifetime INTEGER NOT NULL DEFAULT 0,
    last_announced_at INTEGER,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (token_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_token_balances_board ON token_balances(token_id, balance DESC);
CREATE INDEX IF NOT EXISTS idx_token_balances_user ON token_balances(guild_id, user_id);

-- What each rule has counted toward the next award, per person.
CREATE TABLE IF NOT EXISTS token_progress (
    rule_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    last_counted_at INTEGER,
    day TEXT NOT NULL DEFAULT '',
    day_earned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (rule_id, user_id)
);

-- Every change to a balance, newest last. Never edited.
CREATE TABLE IF NOT EXISTS token_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    delta INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    source TEXT NOT NULL,
    rule_id INTEGER,
    actor_id TEXT,
    note TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_token_ledger_guild ON token_ledger(guild_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_token_ledger_user ON token_ledger(token_id, user_id, id DESC);

-- Optional commands, OFF until a server turns them on from Commands (like every built-in).
--   balance      what you hold (private to you)
--   leaderboard  who holds the most of a token (shown in the channel)
--   give         add or take tokens from a member; starts at Manage Server (1<<5 = 32)
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, created_by
) VALUES (
    '__built_in__', 'balance', 'See your tokens', 0, 1,
    '[{"name":"token","description":"Which token (all of them if left out)","type":3,"required":false}]',
    1, 0, 'NONE', '{}', 'action_only', NULL, NULL, NULL, 'system'
);
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, created_by
) VALUES (
    '__built_in__', 'leaderboard', 'Who holds the most tokens', 0, 1,
    '[{"name":"token","description":"Which token (the first one if left out)","type":3,"required":false}]',
    0, 0, 'NONE', '{}', 'action_only', NULL, NULL, NULL, 'system'
);
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, created_by
) VALUES (
    '__built_in__', 'give', 'Give tokens to a member (a negative number takes them back)', 0, 1,
    '[{"name":"user","description":"Who","type":6,"required":true},{"name":"amount","description":"How many (negative takes away)","type":4,"required":true},{"name":"token","description":"Which token (the first one if left out)","type":3,"required":false},{"name":"reason","description":"Why (kept in the history)","type":3,"required":false}]',
    1, 0, 'NONE', '{}', 'action_only', NULL, NULL, '32', 'system'
);
