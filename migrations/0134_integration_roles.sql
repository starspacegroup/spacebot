-- Roles an integration gives out in its official server (docs/integrations.md
-- § Roles). SpaceBot creates each role itself and an integration can only reach
-- the roles listed here, so its token can never hand out a role a server made.
CREATE TABLE IF NOT EXISTS integration_roles (
  integration_id INTEGER NOT NULL,
  guild_id TEXT NOT NULL,
  role_key TEXT NOT NULL,
  role_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (integration_id, guild_id, role_key)
);

-- Who was given one, so that "exactly these members" can take it off the others.
CREATE TABLE IF NOT EXISTS integration_role_members (
  integration_id INTEGER NOT NULL,
  guild_id TEXT NOT NULL,
  role_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  given_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (integration_id, guild_id, role_key, user_id)
);

CREATE INDEX IF NOT EXISTS idx_integration_role_members_guild
  ON integration_role_members (guild_id);
CREATE INDEX IF NOT EXISTS idx_integration_roles_guild
  ON integration_roles (guild_id);
