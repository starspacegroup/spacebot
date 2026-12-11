# Moderation commands

**Commands → Add moderation commands** adds `/kick`, `/ban`, `/timeout` and `/untimeout` to a
server. They are ordinary custom commands, created **switched off**. Turn on the ones you want.
Edit them like any command: name, wording, who may run them, role rules, whether the reply is
private.

- Each one needs Discord's own permission by default (Kick Members, Ban Members, Moderate
  Members). SpaceBot's role needs the same permission, and must sit above the member it acts on.
- `/ban` can delete up to 7 days of the member's messages. `/timeout` takes minutes (up to 28 days).
  `/untimeout` ends a timeout early (a timeout of 0 minutes).
- Adding them twice changes nothing. A command already created from the pack is left as it is,
  and a name your server already uses is skipped.
- The pack is defined in `src/lib/discord/moderation-pack.ts`.

Not yet: `/unban`, `/warn` and a moderation panel on the member cards in the dashboard. Nothing
in the web interface can kick, ban or time out a member by hand today; only commands and
automations do.
