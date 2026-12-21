# Vote to disconnect

`/votedisconnect user:<member>` lets the people in a voice channel vote to disconnect one of them.
It is **off until a server turns it on** from **Commands**. Anyone may run it; the people in the
channel are the electorate. It disconnects, nothing more: the person can rejoin.

## The round

1. Someone in a voice channel runs `/votedisconnect` on another person in the **same** channel. A
   card goes up in the channel with **Disconnect** and **Keep** buttons. The starter's own vote
   counts as a Disconnect.
2. Only people in that channel can press. The person being voted on cannot. Bots do not count.
   A second press changes the vote.
3. It **passes** when Disconnect votes reach a strict majority of the electorate (everyone in the
   channel except the target and bots), and never fewer than two. SpaceBot then asks Discord where
   the person is now and disconnects them (audit log reason names the starter). A passed vote is one entry in **Logs** (`MEMBER_VOTE_DISCONNECT`,
   moderation category, the starter as actor) and shows on the member's card, so automations and
   the log channel see it like any moderation event.
4. It **fails** as soon as the bar is out of reach, and the card says the person stays.
5. It **closes after two minutes** and the card says nobody was disconnected. The minute
   quorum sweep edits the card; a press on an expired card closes it too.

The electorate is recounted on every press from the live voice roster. Someone who leaves stops
counting, and so does their vote.

## Limits

- At least two other people besides the target must be in the channel.
- One open vote per channel.
- A person may start a vote once every 5 minutes, and may be put to a vote once every 10 minutes,
  however the last one ended.
- Never the server owner, an Administrator, a bot, or yourself. For those, ask a moderator.
- SpaceBot needs **Move Members**. Without it the card says the vote passed but it could not
  disconnect.

## Code

`src/lib/server/vote-disconnect.ts` (the rule `votesNeeded` / `verdict` is pure and
property-tested), wired in `src/routes/api/discord/interactions/+server.ts` (command and `votedc:`
buttons). Migration `0128_vote_disconnect.sql`: the built-in command and tables `vote_disconnects`
and `vote_disconnect_ballots` (removed with the server). Tests: `src/tests/vote-disconnect.test.ts`.

Not yet: a per-server threshold or window.
