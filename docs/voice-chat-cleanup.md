---
title: Voice chat cleanup
layout: default
---

# Voice chat cleanup

Two optional tools for the text chat that sits beside a voice channel. Both are off until a
server owner turns them on.

## Clear a person's messages when they leave

**Settings → Voice chat cleanup** lists the server's voice channels. Tick the ones that should
clear themselves. When someone leaves a ticked channel, or moves out of it into another one,
the bot deletes the messages that person posted in its chat. Other people's messages and
pinned messages stay. **Bot messages that person triggered go too**, from any bot: answers to their slash
commands, and replies to their messages (when the message is still in the chat). The bot needs Manage Messages and Read Message History on the channel.

- **Grace period.** Cleanup runs 45 seconds after the leave, not at once. A dropped connection
  that rejoins in that time keeps its messages. Everyone who left in that time is cleaned in one
  pass, and a channel never has two passes at once, so a whole event ending costs one read of
  the chat. Pending cleanups are held in the gateway's memory: a gateway restart inside the 45
  seconds drops them.
- **List and cache.** The gateway asks the app which channels are ticked
  (`POST /api/voice-chat/{guildId}/leave`) and caches the answer for 5 minutes. If the app is
  down it keeps the last list and retries after 30 seconds. A change takes up to 5 minutes.
- **Scope.** The gateway looks through the newest 500 messages. Messages under 14 days old go in
  bulk, older ones one at a time; Discord's rate limits are queued by discord.js.
- Bots leaving a channel do not trigger it. Only channels everyone can see are listed (the
  channel directory `/topic` uses).

## The first sweep

Switching a channel on also removes every bot message and what people who are **not in the voice channel right now**
posted there. Channels ticked before this existed get it too. This cannot be undone, and the page
says so.

The `sweepGame` workflow operation ("Minute Game Sweep", every minute, in `superadmin-workflow-operations.ts`; the legacy cron route mirrors it) takes one unswept channel per run. For safety:

- **It asks Discord who is in the channel.** The live voice snapshot picks the candidates, then
  Discord's own `GET /guilds/{id}/voice-states/{user}` is asked about each one (up to 10).
  Anyone Discord does not clearly say is gone is spared: someone the snapshot missed, an error,
  or the eleventh author. The snapshot alone is not trusted, because a gateway outage looks
  like an empty channel.
- **It stays inside Cloudflare's 50-subrequest limit.** A pass reads at most 300 messages (3
  calls), checks at most 10 authors, makes at most 3 bulk deletes and deletes at most 20 old
  messages one by one: about 40 calls at most. A test holds it under 45.
- **It cannot loop.** A pass that deleted something runs again next minute; a pass that finds
  nothing stamps the channel swept (`swept_at`). A rate limit leaves it for the next run, a
  channel the bot cannot reach is stamped at once, and after 1,000 passes (about 17 hours at one a minute) it stops anyway. A pass waits out a Discord "slow down" of up to 4 seconds, at most 3 times. Once Discord has rate limited a pass, the pass deletes old messages about one a second (observed: its retry-after of under a second still ran into the next limit after about ten deletes), so a pass takes roughly 20 to 25 seconds. Each pass reads 300 messages. When a window holds nothing to delete (people in the call and pinned messages stay), a cursor moves the next pass to the older messages, until the start of the chat; only then is the channel stamped done. Old messages (over 14 days) cannot be bulk deleted and are the slow part.
- **Every bot message goes** in this first sweep, whoever it answered. Only people are checked against Discord. Pinned messages stay. Only the newest 300 messages are looked at per pass,
  so a very long chat is cleared newest first, a few passes at a time.

Tables: `voice_chat_cleanup` (migrations 0111, 0113). Rules: `src/lib/server/voice-chat-cleanup.ts`
(property-tested). Sweep: `src/lib/server/clearchat-command.ts`. Hook:
`handleVoiceChatCleanup` in `src/lib/discord/gateway.ts`.

## `/clearchat`

`/clearchat channel:<voice channel> [user:<member>]` deletes the messages in a voice channel's
chat: everyone's, or one person's if `user` is given. Pinned messages stay. With `user`, bot messages that person triggered go too. Only people with
Manage Server can run it, and a server turns the command on from Commands (migration 0112,
shipped off). The reply is private and says how many messages went. One run looks through the
newest 300 messages and deletes at most 30 older than 14 days one by one; if Discord asks it to
slow down it says so. Run it again for more.

## The notice

The minute job posts one message in each cleanup channel's chat that says what the cleanup does, and pins it (pinned messages are never cleaned up). It runs before the first sweep, so channels that were already switched on get it too. The message id is stored (`notice_id`), so it is posted once. A failed post is retried on later runs, up to 3 tries. Switching a channel off from the dashboard deletes its notice (best effort). If a channel is at Discord's pin limit, the notice posts but is not pinned and the cleanup may take it down.

## People who post without being in the call

The first sweep removes them once. After that the gateway watches new messages in cleanup channels: if the author is a person, is not in the voice channel, and the channel is ticked, they are queued like a leaver. The same 45 second wait applies, counted from their first message (more messages do not push it back), and anyone who joins the channel by then keeps their messages. Bots and webhooks are not queued, but a bot message that answers a queued person (a slash command or a reply to them) goes with them. Bots that answer a prefix command such as `m!` with a plain message are not tied to anyone and stay until a later sweep.

## Message commands (Apps menu)

Two moderator commands show up when right-clicking a message, under Apps. `delete-message` deletes that message. `delete-messages-from` deletes what the message's author posted in that channel (the newest 300 are looked at, pinned messages stay, and bot messages their commands caused go too). Each also works as a slash command (`message:` takes a link from this server or an id; `user:` picks the person). They work in any channel, not just voice chats, and the bot needs Manage Messages there.

They are built-ins and start off. A server turns them on from Commands, and decides who may use them there: the permission level (they start at Manage Messages) and role rules. The same gate as every command runs before the handler. Nothing is stored.

## Safety rules added after review

- The dashboard only accepts this server's voice and stage channels, and the sweep and the notice check again with Discord that a channel belongs to the server and is a voice or stage channel before touching it.
- A read that Discord refuses for a passing reason (busy, 5xx) leaves the channel for the next run; it is not stamped done.
- A pass checks at most 10 people with Discord (that is the subrequest budget); more than that are left alone that pass and the result says how many. When a window holds nothing to delete, the cursor moves on, so in the rare case of 10 or more stale-snapshot people in one window, some gone people's messages in that window can be missed; `/clearchat` or a later sweep covers them.
- The notice is deleted if it cannot be pinned, and retried (3 tries), because an unpinned notice would be cleaned up like any bot message.
- Before each person's deletes the gateway checks again that they have not rejoined.
- When the voice sweep ran in a minute, waiting channel renames wait for the next minute (the Workers limit on requests per run).
