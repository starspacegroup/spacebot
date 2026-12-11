# Moderation commands

**Commands → Add moderation commands** adds `/kick`, `/ban`, `/unban`, `/timeout` and `/untimeout` to a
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

## From the dashboard

Anywhere a member's name appears in the admin pages, hovering it (or clicking, to keep the card
open) shows their card. At the bottom are **Time out**, **Kick** and **Ban**. Pick one, choose how
long (or how much message history to delete), add a reason, and confirm. The reason goes in
Discord's audit log.

- Only people who can already manage this server in the dashboard can use them.
- You cannot act on yourself. Discord decides the rest: SpaceBot needs the matching permission
  and its role must sit above the member's. If not, the card says so.
- Every action is written to **Logs** as a normal moderation event (kick, ban, timeout, unban),
  with you as the actor and `source: dashboard` in the details.
- Unban and end-timeout are commands only for now (`/unban`, `/untimeout`), because a banned
  member is not on any list the cards appear on.
- Code: `src/lib/server/moderation.ts`, `POST /api/admin/[serverId]/moderate`,
  `src/lib/components/MemberName.svelte`.

Not yet: `/warn` (needs somewhere to keep warnings), and a list of current bans to unban from.
