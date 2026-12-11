# Moderation

Moderation works three ways, and they follow the same rules.

- **Commands.** **Commands → Add moderation commands** adds `/warn`, `/kick`, `/ban`, `/unban`,
  `/timeout` and `/untimeout`. They are ordinary custom commands, created **switched off**. Turn on
  the ones you want. Edit them like any command: name, wording, who may run them, role rules,
  whether the reply is private.
- **Member cards.** Hover (or focus) a member's name anywhere in the admin pages. The card has
  **Warn**, **Time out**, **Kick** and **Ban**. Pick one, add a reason, confirm. The name itself
  links to the member's page.
- **Moderation page.** **Moderation** (on the dashboard home, or search for it) lists current bans
  with an **Unban** button, and the latest warnings.

## The rules

SpaceBot acts with its own role, so it checks that **you** could do it yourself:

1. Nobody can act on the **server owner**.
2. You need Discord's own permission: Kick Members to kick, Ban Members to ban or unban, Moderate
   Members to time out or warn. (From the dashboard. For commands, the command's own permission
   and role rules decide who may run it, as for any command.)
3. Your highest role must be **above** theirs. The owner outranks everyone. Lifting a ban needs no
   rank, since the person is not in the server.
4. Platform superadmins skip 2 and 3 in the dashboard, but never 1.

This is `dafny/ModerationGate.dfy`, proved and compiled to `src/lib/server/generated/`, called from
`src/lib/server/moderation-gate.ts`. A command checks it in `refuseCommandTarget`
(`src/lib/automation/engine.ts`). If Discord cannot tell SpaceBot who outranks whom, the action is
refused, not guessed. Acting on yourself is not checked; automations (no person asking) are not
either.

SpaceBot's own role must also be above the member, and have the permission. If not, Discord says no
and the card or command reply says why.

## Details

- `/ban` can delete up to 7 days of the member's messages. `/timeout` takes minutes (up to 28
  days). `/untimeout` ends a timeout early.
- A **warning** is a record: nothing happens to the member. `/warn` replies in the channel so the
  member sees it; the others reply privately. Warnings show on the member card and on the Moderation
  page. Table `member_warnings` (migration 0122), removed with the server.
- Reasons go in Discord's audit log. They are percent-encoded on the way, so emoji and accents work.
- Every dashboard action is written to **Logs** as a moderation event (warn, timeout, kick, ban,
  unban), with `source: dashboard`. The actor's name comes from the member cache, not from the
  browser. Twenty actions a minute per moderator, then it asks you to wait.
- Adding the commands twice changes nothing. A name your server already uses is skipped.
- Code: `src/lib/discord/moderation-pack.ts`, `src/lib/server/moderation.ts`,
  `POST /api/admin/[serverId]/moderate`, `GET /api/admin/[serverId]/bans`,
  `src/lib/components/MemberName.svelte`, `src/routes/admin/[serverId]/moderation/`.

Not yet: removing a warning from the dashboard, DMing the member when they are warned, and
automatic escalation (three warnings means a timeout).
