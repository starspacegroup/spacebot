# Server tokens

A server owner names a **token** (Stars, Coins, Karma...) and says what earns it. Members earn it
by messaging and by time in voice; moderators can give or take it by hand; the bot can announce
milestones. Admin page: **Tokens** (`/admin/<server>/tokens`), full administrators only.

## What an owner controls

**The token:** name, plural, emoji, description, on/off (off keeps balances but stops earning and
hides it from the commands), a cap on what one member can hold (lowering it trims balances above
it). Up to 5 tokens per server; names are unique per server.

**Rules** (up to 10 per token; a member can earn from several at once):

|                                                  | message    | voice                                    |
| ------------------------------------------------ | ---------- | ---------------------------------------- |
| Amount, and "for every N ..."                    | N messages | N minutes                                |
| Daily cap per member (UTC day)                   | yes        | yes                                      |
| Cooldown between counted messages                | yes        |                                          |
| Shortest message (characters)                    | yes        |                                          |
| Not while alone / not while muted or deafened    |            | yes (both on by default)                 |
| Only these channels / every channel except these | yes        | yes                                      |
| Members with these roles do not earn             | yes        | no (roles are not in the voice snapshot) |
| Pause one rule                                   | yes        | yes                                      |

Bots never earn. Messages count when posted; editing or deleting later changes nothing.

**Announcements:** never / when a balance passes a milestone / every time someone earns. To a
channel, to the member in a DM, or both. The text is a template in the automation language
(`docs/automation-template-language.md`) with `{user.mention}`, `{user.name}`, `{token.name}`,
`{token.plural}`, `{token.emoji}`, `{amount}`, `{balance}`, `{milestone}`, `{reason}`. The message
only ever mentions the member who earned (`allowed_mentions`), so a token name cannot ping anyone.
"Every time" is throttled to one message per member per token every 10 minutes; milestones always
go out. At most 5 announcements are sent per pass.

**Members and history:** a leaderboard with give / take / set by hand (with a reason and an
"announce it" switch), the last 30 changes, and a danger zone: reset everyone to 0 (history kept)
and delete the token (type its name to confirm).

## Commands for members (optional)

Built-ins, **off** until a server turns them on under Commands, like every built-in:

- `/balance [token]` what you hold (private to you).
- `/leaderboard [token]` the top 10, shown in the channel (mentions do not ping).
- `/give user amount [token] [reason]` give, or take with a negative number. Starts at Manage
  Server; the server decides who else may use it (the normal command access rules).

A server's own custom command with the same name keeps working and wins (two commands with one
name would fail the whole sync, so the built-in is left out of that server's list).

## How it is built

| Part                                                                 | Where                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Rules, limits, validation, announcement text (pure, property-tested) | `src/lib/tokens/engine.ts`                                                            |
| Plain-English rule summary                                           | `src/lib/tokens/describe.ts`                                                          |
| Tables, balances, ledger, earning                                    | `migrations/0121_server_tokens.sql`, `src/lib/db/tokens.ts`                           |
| Announcing, the minute job                                           | `src/lib/server/token-announce.ts`                                                    |
| Commands                                                             | `src/lib/server/token-commands.ts`                                                    |
| Admin pages and editor                                               | `src/routes/admin/[serverId]/tokens/`, `src/lib/components/tokens/TokenEditor.svelte` |

- **Messages** are awarded in `/api/logs/create` as they happen, **whether or not the server
  records the message category** (the log filter must not switch off earning).
- **Voice** is awarded by the minute job ("Minute Game Sweep" and `/api/cron` `sweep_game`) from
  `live_voice_states`: one minute per run per person. It looks at 400 people per run at most. A
  gateway outage shows as an empty or stale snapshot, so voice earning pauses or lags with it.
- A balance changes with one SQL statement that clamps in the database (`MIN(cap, MAX(0, balance +
?))`), so two awards that land together still add up. `token_ledger` is append-only; it holds
  every change (rule, manual, reset). Progress per rule and member lives in `token_progress`.
- Deleting a server deletes all of it (`server-deletion.ts`).

## Known limits

- Rule summaries on the pages are English only; the rest of the page is translated.
- The progress counter and the ledger line are written after the balance statement, so two awards
  for the same person landing in the same instant can leave a ledger line a little off. The
  balance itself stays right.
- Role exclusions do not apply to voice rules.
- No transfers between members, no shop or spending yet, and no automation trigger for "token
  earned". Ideas for later in `planning/IDEAS.md`.
