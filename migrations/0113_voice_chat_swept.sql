-- A cleanup channel is swept once, soon after it is switched on: messages from people who are not
-- in the voice channel go. NULL means not swept yet (rows from before this column included, so
-- they get their sweep too); a minute job does it and stamps the time.
ALTER TABLE voice_chat_cleanup ADD COLUMN swept_at TEXT;
ALTER TABLE voice_chat_cleanup ADD COLUMN sweep_tries INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_voice_chat_cleanup_pending ON voice_chat_cleanup(swept_at)
    WHERE swept_at IS NULL;
