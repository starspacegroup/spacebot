-- /room is off by default: a server owner elects to turn it on, like /timebox (0070).
--
-- 0061 shipped it on for every server. Servers that already use rooms keep it: any server
-- with a room preset or a room on record gets an override that turns it on, and an existing
-- override that left the choice open (enabled IS NULL) is set on. An override that already
-- says on or off is not touched. Every other server loses /room from its command list at its
-- next command sync, until its owner turns it on under Commands.

INSERT OR IGNORE INTO built_in_command_overrides (guild_id, command_id, enabled)
SELECT g.guild_id, c.id, 1
  FROM (SELECT guild_id FROM channel_presets
        UNION SELECT guild_id FROM managed_channels) g
  JOIN commands c ON c.guild_id = '__built_in__' AND c.name = 'room' AND c.is_built_in = 1;

UPDATE built_in_command_overrides
   SET enabled = 1, updated_at = CURRENT_TIMESTAMP
 WHERE enabled IS NULL
   AND command_id IN (SELECT id FROM commands
                       WHERE guild_id = '__built_in__' AND name = 'room' AND is_built_in = 1)
   AND guild_id IN (SELECT guild_id FROM channel_presets
                    UNION SELECT guild_id FROM managed_channels);

UPDATE commands
   SET enabled = 0, updated_at = CURRENT_TIMESTAMP
 WHERE guild_id = '__built_in__' AND name = 'room' AND is_built_in = 1;
