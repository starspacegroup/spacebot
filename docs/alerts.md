---
title: Alerting
layout: default
---

# Alerting

## Sentry

Configure project alerts for new issues, error-rate spikes, and transaction latency regressions after `SENTRY_DSN` is set.

## Cloudflare

Enable notifications for Pages deploy failures, Worker exceptions, D1 errors, and high 5xx rates.

## Internal Health

Use uptime checks against the homepage, `/api/openapi.json`, runner negotiation, and Discord interactions endpoint signature validation probes.

## Superadmin DM alerts

Each superadmin (the ids in `ADMIN_USER_IDS`) can choose which events SpaceBot DMs them about, under **Admin → Superadmin → My DM Alerts**. Choices are per person and stored in `global_settings` as `superadmin_dm_alerts:<user id>`. Everything starts off.

| Alert                          | Raised from                                                                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_signin`                  | the OAuth callback, on a first sign-in                                                                                                                                                        |
| `server_joined`, `server_left` | the gateway (`GuildCreate` / `GuildDelete`), through `POST /api/superadmin/alerts/notify` with the bot token. A `GuildDelete` for an unavailable guild is an outage and is ignored            |
| `directory_listed`             | the listing editor, when a server turns its listing on                                                                                                                                        |
| `idea_submitted`               | `submitIdea`'s two callers: the `/idea` command and the Ideas page. Not sent for a repeat of the same text. The DM has the title, sender, server, and a 400-character excerpt in a code block |

`user_signin` still honours the older install-wide `superadmin_first_login_dm_enabled` switch for a superadmin who has not made their own choice. To add an alert, add it to `ALERT_CATEGORIES` in `src/lib/server/superadmin-notifications.ts` and call `notifySuperAdmins` from where it happens.
