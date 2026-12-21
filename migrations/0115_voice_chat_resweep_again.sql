-- The 200-pass cap stamped a channel done while old messages were still being deleted.
-- Clear the stamp so the sweep resumes under the higher cap.
UPDATE voice_chat_cleanup SET swept_at = NULL, sweep_tries = 0;
