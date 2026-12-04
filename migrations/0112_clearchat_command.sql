-- /clearchat: delete the messages in a voice channel's chat (everyone's, or one person's). A
-- built-in handled by src/lib/server/clearchat-command.ts, OFF until a server turns it on from
-- Commands, and gated to Manage Server (default_member_permissions 32 = 1<<5). No tables.
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, created_by
) VALUES (
    '__built_in__', 'clearchat', 'Delete the messages in a voice channel''s chat', 0, 1,
    '[{"name":"channel","description":"The voice channel whose chat to clear","type":7,"required":true,"channel_types":[2,13]},{"name":"user","description":"Only clear this person''s messages (everyone''s if blank)","type":6,"required":false}]',
    1, 1,
    'NONE', '{}',
    'action_only', NULL, NULL,
    '32', 'system'
);
