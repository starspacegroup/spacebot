-- Sweep the already-ticked channels again: the first pass cap was too low for a long chat under
-- Discord's bulk-delete rate limit, and the first sweep now also removes every bot message.
UPDATE voice_chat_cleanup SET swept_at = NULL, sweep_tries = 0;
