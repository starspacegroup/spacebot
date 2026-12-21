# Automation template language

Any automation text field that supports variables accepts `{...}`. A bare path (`{user.name}`) works as it always did. Anything else is an expression in a small language.

```
{user.name}                               alice jones
{user.name | first | title}               Alice
{user.name | initials}                    AJ
{channel.members | join(", ")}            Zed, alice, Bob
{channel.count > 3 ? "busy" : "chill"}    chill
{"Lounge (" + channel.count + ")"}        Lounge (3)
{(n + 1) * 2}                             12
```

Values are text, numbers, true/false, lists, or nothing. A missing value is nothing and prints as an empty string. A bare `{path}` that does not exist stays as written, as before.

## Filters (`value | name` or `value | name(args)`)

- **text:** `upper lower title trim first last word(n) before(s) after(s) initials slug truncate(n[, tail]) replace(from, to) prefix(s) suffix(s) default(x) length`
- **list:** `join(sep) count sort reverse unique take(n) skip(n) first last`
- **number:** `add(n) sub(n) mul(n) div(n) round abs min(n) max(n)`
- **test:** `contains(x) startswith(x) endswith(x) not`

`prefix` and `suffix` print nothing when the value is empty, so `{nick | suffix("'s room")}` never leaves a bare "'s room".

## Operators

Loosest to tightest: `? :`, `||`, `&&`, `== != < <= > >=`, `+ -`, `* /`, `!` and unary `-`, then `|`. `+` adds numbers and joins anything else as text. Divide by zero is 0. Parentheses group.

## Limits

An expression is at most 500 characters, 20 levels deep, with at most 200 filter calls; a value is cut at 2,000 characters and the whole result at 4,000. There are no loops and no way to reach anything outside the variables the automation is given (nothing from the prototype chain, which also closes `{constructor}` in the plain form). An expression that does not parse is left as written; the evaluator never throws.

Code: `src/lib/automation/template-language.ts`, wired in through `processTemplate` in `engine.ts`. Tests: `src/tests/template-language.test.ts`.

## Voice variables

On voice join, leave and move events: `{channel.members}` (a list of display names of the people in the channel after the change, bots left out, up to 50) and `{channel.count}`.

# Rename channel

The action "Rename Channel" renames a channel (default: the channel the event happened in) to a name written in the language above, or puts its original name back (`restore`).

Examples: on voice join, `{user.name | first | title}'s room`; on voice join and leave, `Lounge ({channel.count})`; on leave when `{channel.count} == 0`, mode `restore`.

Discord allows two renames per channel every ten minutes. So a rename goes through `channel-rename.ts`:

- the original name is remembered the first time (table `channel_renames`) and is never overwritten by one of the automation's own names;
- when two renames were already applied in the last ten minutes, the new name waits. A newer wait replaces an older one, so a busy channel ends on the latest name, once. The minute job (the workflow sweep, `drainRenames`) applies it when the window opens;
- a name equal to the current one is not sent;
- the channel must belong to the automation's server.

The gateway has no database, so a rename from a voice event is sent to `POST /api/automations/{guildId}/rename` (bot-authed), which renders the name from the event and does the rename. The same code runs for slash-command automations in the app.
