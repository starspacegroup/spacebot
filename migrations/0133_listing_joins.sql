-- People who joined through a listing's own invite, per UTC day.
--
-- Discord gives an invite one running use count and no history, so listing_invite_state keeps
-- the count last seen and listing_invite_joins adds up the difference. Only an invite
-- SpaceBot made is counted: a hand-made link may be shared elsewhere. No person is stored.
CREATE TABLE IF NOT EXISTS listing_invite_state (
	guild_id TEXT PRIMARY KEY,
	code TEXT,                   -- NULL: the listing's invite is not one the bot made
	last_uses INTEGER NOT NULL DEFAULT 0,
	counted_since TEXT,          -- 'YYYY-MM-DD', the first day a bot invite was watched
	checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS listing_invite_joins (
	guild_id TEXT NOT NULL,
	day TEXT NOT NULL,           -- 'YYYY-MM-DD' (UTC)
	joins INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (guild_id, day)
);
