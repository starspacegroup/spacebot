-- Two moderation commands for the Apps menu (right-click a message > Apps):
--   delete-message         delete that message
--   delete-messages-from   delete what that message's author posted in this channel
-- Built-ins handled by src/lib/server/message-delete-commands.ts, OFF until a server turns them
-- on from Commands. They start at Manage Messages (default_member_permissions 8192 = 1<<13); the
-- server picks who else may use them (roles) or narrows them from the same Commands page. Each
-- also has a slash form, because Discord registers a message command next to a slash command.
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, context_menu_message, created_by
) VALUES (
    '__built_in__', 'delete-message', 'Delete a message', 0, 1,
    '[{"name":"message","description":"The message link or id","type":3,"required":true}]',
    1, 0,
    'NONE', '{}',
    'action_only', NULL, NULL,
    '8192', 1, 'system'
);
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, context_menu_message, created_by
) VALUES (
    '__built_in__', 'delete-messages-from', 'Delete what a person posted in this channel', 0, 1,
    '[{"name":"user","description":"Whose messages to delete","type":6,"required":true}]',
    1, 1,
    'NONE', '{}',
    'action_only', NULL, NULL,
    '8192', 1, 'system'
);
