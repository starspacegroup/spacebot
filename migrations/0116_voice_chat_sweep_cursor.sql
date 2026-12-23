-- The sweep only read the newest 300 messages, so what stays there (people in the call, pins) hid
-- everything older. The cursor walks back through the chat; clear it and sweep again from the top.
ALTER TABLE voice_chat_cleanup ADD COLUMN sweep_cursor TEXT;
UPDATE voice_chat_cleanup SET swept_at = NULL, sweep_tries = 0, sweep_cursor = NULL;
