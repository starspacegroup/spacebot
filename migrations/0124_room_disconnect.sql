-- Add /room disconnect next to /room kick.
--
-- kick removes someone for good: it denies them the room, then drops them from
-- voice. disconnect only drops them from the voice channel; their access is
-- untouched, so they can rejoin.
--
-- The subcommand is appended to the stored command rather than the whole shape
-- being rewritten, so anything an earlier migration changed on /room survives.
-- The NOT LIKE guard makes a second run a no-op.

UPDATE commands
SET options = json_insert(
        options,
        '$[#]',
        json('{"name":"disconnect","description":"Disconnect someone from voice (they can rejoin)","type":1,"options":[{"name":"user","description":"Who to disconnect","type":6,"required":true}]}')
    ),
    action_config = json_insert(
        action_config,
        '$.actions[#]',
        json('{"type":"MANAGE_MANAGED_CHANNEL","group":"disconnect","condition":{"mode":"if_equals","option":"__subcommand","value":"disconnect"},"config":{"verb":"disconnect","allow_moderators":true}}')
    ),
    updated_at = CURRENT_TIMESTAMP
WHERE guild_id = '__built_in__'
  AND name = 'room'
  AND options NOT LIKE '%"name":"disconnect"%';
