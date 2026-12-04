-- Voice channels whose text chat is cleared per member: when someone leaves the voice channel,
-- the bot deletes the messages they posted in that channel's chat. Off unless the owner adds
-- the channel here. One row per (server, voice channel).
CREATE TABLE IF NOT EXISTS voice_chat_cleanup (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    enabled_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (guild_id, channel_id)
);
