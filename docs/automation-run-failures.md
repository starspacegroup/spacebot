# Automation run failures

A failed run shows its recorded error in two places: the card on the
Automations page, and the recent executions table under Statistics →
Automations. Known errors get a plain explanation
(`src/lib/automation/failure-reason.ts`).

## Missing channel warning

Both pages warn when an automation names a channel that does not exist in the
server. `src/lib/server/automation-channels.ts` checks the synced channel
directory first. It confirms an id that the directory lacks with Discord,
because the directory does not hold threads. It warns only when Discord says the
channel does not exist or belongs to another server. One page load asks Discord
about 10 ids at most.

The automation stays on. The owner picks a new channel or turns it off.
