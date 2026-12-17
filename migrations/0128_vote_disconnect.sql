-- /votedisconnect user:<member>: members of a voice channel vote to disconnect one of them. A
-- built-in handled by src/lib/server/vote-disconnect.ts, OFF until a server turns it on from
-- Commands. Anyone may run it (no default_member_permissions): the people in the channel are
-- the electorate. Disconnect only, never a kick or ban: the person can rejoin.
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    created_by
) VALUES (
    '__built_in__', 'votedisconnect', 'Start a vote to disconnect someone from your voice channel', 0, 1,
    '[{"name":"user","description":"The person in your voice channel to vote on","type":6,"required":true}]',
    0, 0,
    'NONE', '{}',
    'action_only', NULL, NULL,
    'system'
);

CREATE TABLE IF NOT EXISTS vote_disconnects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    starter_id TEXT NOT NULL,
    -- the card's message, filled in once Discord has posted it (the sweep edits it at expiry)
    message_id TEXT DEFAULT NULL,
    -- open | passed | failed | expired | error
    status TEXT NOT NULL DEFAULT 'open',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    resolved_at DATETIME DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_vote_disconnects_guild_channel
    ON vote_disconnects(guild_id, channel_id, status);
CREATE INDEX IF NOT EXISTS idx_vote_disconnects_guild_target
    ON vote_disconnects(guild_id, target_id, created_at);

CREATE TABLE IF NOT EXISTS vote_disconnect_ballots (
    vote_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    -- 1 = disconnect, 0 = keep
    yes INTEGER NOT NULL,
    PRIMARY KEY (vote_id, user_id)
);
