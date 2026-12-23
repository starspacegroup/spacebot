-- The bot posts one pinned notice in each cleanup channel saying what the cleanup does.
-- notice_id is that message (NULL until posted); notice_tries caps retries when posting fails.
ALTER TABLE voice_chat_cleanup ADD COLUMN notice_id TEXT;
ALTER TABLE voice_chat_cleanup ADD COLUMN notice_tries INTEGER NOT NULL DEFAULT 0;
