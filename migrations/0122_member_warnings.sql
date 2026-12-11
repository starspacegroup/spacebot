-- Warnings a moderator gives a member, from the dashboard or a /warn command.
-- A warning is a record, not a punishment: nothing happens to the member automatically.
CREATE TABLE IF NOT EXISTS member_warnings (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	guild_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	moderator_id TEXT,
	moderator_name TEXT,
	reason TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'dashboard',
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_member_warnings_member ON member_warnings(guild_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_member_warnings_recent ON member_warnings(guild_id, created_at);
