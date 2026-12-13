# Automation editor

Admin → Automations → **New** and **Edit** share one component,
`src/lib/components/automations/AutomationEditor.svelte`. It lays the automation
out as a flow: **When** (events), **Only if** (conditions), **Then** (actions),
under a sentence that says what the automation does and updates as you edit
("When member joined the server, but only if the account is at least 3 days old,
SpaceBot will send the member who triggered it a direct message.").

## Rules

- **Nothing stored changes shape.** The editor still posts `trigger_events[]`,
  `action_type[]`, `action_config.<index>.<key>` and `filter.<key>`; the page
  actions parse them as before. No migration.
- The pure logic is in `src/lib/automation/editor.ts` (state normalisation,
  validation, the summary sentence). Tests: `src/tests/automation-editor.test.ts`.
- Validation runs live but shows errors after the first save attempt. Errors
  block the save; warnings (a message with no channel, SpaceBot's own messages
  as a trigger, kick/ban with no conditions) do not.
- A condition left blank is an error. Templates leave `channel_id: ''` on
  purpose, and an empty list would silently match nothing.
- A condition that does not apply to the chosen events is shown dimmed and is
  not saved, as the old editor did.
- Settings of each action come from its `configSchema` (`ActionConfigFields.svelte`).
  A new config field type needs a branch there and, if it can be required, in
  `validateAutomation`.
- The on/off switch on the edit page posts to the list page's `?/toggle` action
  and takes effect at once. On the new page it only sets the starting state
  (`start_enabled`); the server's safety limit can still create it switched off.
- Strings are `automations.*` in `src/lib/i18n/en.ts` and `es.ts`; a test checks
  both catalogues have every key the editor uses.

## Not here

There is no dry run: the engine has no "test fire" entry point, so the editor
does not pretend to one. The message editor already previews the message text.
