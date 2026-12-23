---
title: The /help command
layout: default
---

# The `/help` command

`/help` answers one question: **what can I run here?**

It is built per member, from the server's real command set, filtered to what
that member's permissions actually allow, and replied ephemerally. A moderator
and an ordinary member asking the same question get different answers, and
neither is shown something they would be refused.

## On by default, and an owner can turn it off

`/help` ships on for every server, like any built-in, and a server owner can switch it off
under Commands (and change its permission gate). It used to be forced on; `ALWAYS_ENABLED_BUILT_INS`
(`src/lib/db/commands.ts`) is now empty. Put a command name in it to force that command on again:
the override is then ignored, the write refused, and the dashboard shows an **Always on** section.

A server that turned `/help` off left its members with no way to ask the bot what it does. That is
the owner's choice to make.

Registration does not depend on that list. `Events.GuildCreate` calls
`POST /api/guilds/{guildId}/sync-commands` (bot-token authenticated, like the room lobby), so a
freshly invited bot registers its enabled commands at once instead of waiting for an admin to save
one. That handler ignores the GuildCreate burst that arrives while the gateway is starting up,
which is not a join; those all land before the client is ready.

## What gets listed

`collectGuildCommands` (`src/lib/discord/commands.ts`) is the single source for
both `/help` and `syncGuildCommands`. Registering and listing read the same
set on purpose — the alternative is a command that exists in Discord and not in
the help, or the reverse.

| Source        | Where it comes from                                           |
| ------------- | ------------------------------------------------------------- |
| `built-in`    | `commands` rows under `__built_in__`, guild overrides applied |
| `server`      | The guild's own enabled commands                              |
| `integration` | Commands from the guild's enabled integrations                |

A command family is listed with its subcommands underneath, so `/room` shows
`/room create`, `/room lock` and the rest rather than one opaque line.

When two sources register the same name, the first (built-in) wins, except for
`/game`: the *Space Game integration's subcommands are merged into the built-in
`/game` entry, the way the sync merges them in Discord, and the entry says that
`/play` works too. `/play` itself is not listed; it is the same command.

## Filtering

`memberMayUseCommand` decides (the permission level plus role rules, see
[Command access](command-access.md)), the same function the interaction
dispatcher uses to gate the command itself. That matters: Discord's own
`default_member_permissions` gate is advisory, and this is the one that decides
whether the command would actually run.

It **fails closed**. A restricted command whose caller's permissions cannot be
read is left out — a DM has no member, and guessing "allowed" would advertise
moderator commands to everyone.

Filtering stops at the command gate. `/room` has role lists of its own in its
preset, and a member whose roles that preset denies still sees `/room` here;
the command is available to them, and it explains itself when they run it.

## Limits

Discord caps an embed at 25 fields and a field value at 1024 characters. A
server with more commands than that gets the overflow named in a final field
rather than silently cut — a member who cannot see a command in help concludes
it does not exist.

## In DMs

A DM has no guild and no member, so `/help` lists the built-ins whose
`dm_permission` lets Discord deliver them there.

## Where the code is

| Piece                  | File                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| Listing and embed      | `src/lib/discord/help.ts`                                                                              |
| Shared command set     | `collectGuildCommands` in `src/lib/discord/commands.ts`                                                |
| Forced-on list (empty) | `ALWAYS_ENABLED_BUILT_INS` in `src/lib/db/commands.ts`                                                 |
| Interaction handling   | `src/routes/api/discord/interactions/+server.ts`                                                       |
| Join registration      | `src/routes/api/guilds/[guildId]/sync-commands/`, `Events.GuildCreate` in `src/lib/discord/gateway.ts` |
| Stored row             | `migrations/0066_help_command_dynamic.sql`                                                             |
