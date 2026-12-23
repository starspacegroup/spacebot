-- Channels an automation has renamed ("Rename channel" action). One row per channel:
--   original_name  what the channel was called before the first rename, so "restore" can put it back
--   pending_name   a rename Discord would not take yet (two per channel per ten minutes); the
--                  minute job applies it when the limit allows. NULL when nothing is waiting.
--   restoring      1 when the pending rename is the restore, so the row goes away once it lands
--   applied_log    JSON array: when the last renames were applied (epoch ms), for the rate limit
CREATE TABLE IF NOT EXISTS channel_renames (
    guild_id      TEXT NOT NULL,
    channel_id    TEXT NOT NULL,
    original_name TEXT NOT NULL,
    pending_name  TEXT,
    restoring     INTEGER NOT NULL DEFAULT 0,
    applied_log   TEXT NOT NULL DEFAULT '[]',
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (guild_id, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_renames_pending ON channel_renames(pending_name)
    WHERE pending_name IS NOT NULL;
