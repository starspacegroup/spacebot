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
pinned messages stay.

- **When you tick a channel**, the app sweeps it once: messages from people who are not in that
  voice channel right now go (judged from the live voice snapshot, so it can lag a minute).
  Bots' messages and pinned ones stay. Same 500-message look and deletion caps as below.
- The gateway asks the app which channels are ticked (`POST /api/voice-chat/{guildId}/leave`)
  and caches the list for 5 minutes, so a change takes up to 5 minutes to apply and a leave in
  a server with nothing ticked costs nothing.
- It looks through the newest 500 messages in the chat. Messages under 14 days old go in bulk;
  older ones are deleted one at a time, at most 25 per leave (Discord's rate limits).
- The bot needs Manage Messages and Read Message History on the channel.
- Bots leaving a channel do not trigger it.
- Only channels everyone can see appear in the list (the same channel directory `/topic` uses).

Table: `voice_chat_cleanup` (migration 0111). Rules: `src/lib/server/voice-chat-cleanup.ts`
(property-tested). Hook: `handleVoiceChatCleanup` in `src/lib/discord/gateway.ts`.

## `/clearchat`

`/clearchat channel:<voice channel> [user:<member>]` deletes the messages in a voice channel's
chat: everyone's, or one person's if `user` is given. Pinned messages stay. Only people with
Manage Server can run it, and a server turns the command on from Commands (migration 0112,
shipped off). The reply is private and says how many messages went. It looks through the
newest 500 messages and deletes up to 50 older than 14 days singly; run it again for more.
