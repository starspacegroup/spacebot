---
title: Admin forms
layout: default
---

# Admin forms: switch or checkbox

The dashboard has one on/off control: `src/lib/components/Switch.svelte`.
Every page and form uses it. Do not write a second toggle style.

## The rule

| The control is                                        | Use             |
| ----------------------------------------------------- | --------------- |
| One setting that is on or off                         | `Switch`        |
| A view option that is on or off (for example, "Bots") | `Switch`, small |
| A pick of items from a list (roles, scopes, channels) | Checkbox        |
| A row selection, or "select all"                      | Checkbox        |
| A confirmation tick before a dangerous action         | Checkbox        |

A quick test: if many inputs share one `name` and each has its own `value`,
it is a list pick. Keep the checkboxes. If the input stands alone, it is a
setting. Use `Switch`.

## Where the enable switch goes

Put the switch that enables or disables the item at the top of its editor or
card, next to the heading or the name. Do not put it at the bottom of the form.

Examples: the Rooms preset editor, the token editor, the game cards on the
Activity page, the superadmin workflow editor.

## How to use Switch

```svelte
<Switch
	name="enabled"
	bind:checked={enabled}
	label="Enabled"
	description="When off, members cannot make new rooms from this preset."
/>
```

`Switch` is a real `<input type="checkbox" role="switch">`. A form POST carries
the same field as a bare checkbox, so the server code does not change.

| Prop          | Use                                                                |
| ------------- | ------------------------------------------------------------------ |
| `name`        | The form field name. Omit it when the value does not go in a POST. |
| `value`       | The value the POST carries when on. The default is `on`.           |
| `checked`     | The state. Use `bind:checked` for local state.                     |
| `label`       | The text next to the switch. It is always necessary.               |
| `description` | A second line of help text.                                        |
| `disabled`    | Stops changes and dims the control.                                |
| `size`        | `md` (default) or `sm`. Use `sm` in card headers and filter bars.  |
| `title`       | A tooltip.                                                         |
| `onchange`    | Runs after a change, with `(checked, event)`.                      |

### Pages that save at once

Pass `onchange` to save the change immediately:

```svelte
<Switch name="nsfw" bind:checked={nsfw} label={tr('listing.nsfw')} onchange={() => queueSave()} />
```

### State that the server owns

When a request sets the state, pass `checked` without `bind:` and send the
request from `onchange`:

```svelte
<Switch
	checked={template.enabled}
	label={template.enabled ? 'Enabled' : 'Disabled'}
	onchange={() => ontoggle?.(template)}
/>
```

## The guard

`src/tests/toggle-unified.test.ts` counts each bare `type="checkbox"` in
`src/**/*.svelte`. It has a list of the files that can have one, with the count
and the reason. A new bare checkbox makes the test fail. Then do one of these:

1. If it is an on/off setting, change it to `Switch`.
2. If it is a list pick, a row selection, or a confirmation, update the list in
   the test.

## What is not a checkbox

The enable toggles on the Commands page and the Automations list are buttons
that send a request. They have the same track and thumb as `Switch`.
