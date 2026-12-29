---
title: SpaceBot Documentation
layout: default
---

# SpaceBot Documentation

SpaceBot is a self-hosted Discord bot platform: a **SvelteKit 2 / Svelte 5** web
dashboard plus Discord integration, deployed on **Cloudflare Pages** and backed by
**Cloudflare D1** (SQLite). It runs as several cooperating runtimes that share one
database — see the architecture overview below.

> Source: [github.com/starspacegroup/spacebot](https://github.com/starspacegroup/spacebot) ·
> Project [README](https://github.com/starspacegroup/spacebot/blob/main/README.md) ·
> [Contributing](https://github.com/starspacegroup/spacebot/blob/main/CONTRIBUTING.md)

## Start here

- [Architecture](architecture.md) — the four+ runtimes and the request → event → automation flow
- [API reference](api.md) — REST endpoints and authentication
- [MCP server](mcp.md) — connect an AI tool to your server
- [Integrations](integrations.md) — external integration protocol
- [Admin forms](admin-forms.md) — when to use the shared Switch and when to use a checkbox; the enable switch goes at the top

## Features & subsystems

- [Word commands](word-commands.md) — `/define` and `/synonym`, off until a server turns them on
- [Idea box](ideas.md) — `/ideas` and `/idea`: anyone signed in sends an idea; the superadmin reads them ranked by merit and effort
- [Web performance and security headers](web-performance.md) — Lighthouse and Observatory findings, what was changed, how to re-measure
- [Share cards](share-cards.md) — what a shared link looks like: the route table, the prebuilt card images, how to add a page
- [Status page](status.md) — `/status` and `/api/status`: what is measured, how incidents open and close, what it cannot see
- [Announcement channel](announcements.md) — where SpaceBot posts global changes and important alerts
- [AI Autopilot](ai-autopilot.md) — DM autopilot via Cloudflare Queues + the orchestrator worker
- [Local Runner v2](local-runner-v2.md) — typed jobs, VS Code bridge, artifacts
- [Superadmin Workflows](superadmin-workflows.md) — scheduled workflow engine + cron dispatch
- [Superadmin logs and relations](superadmin-logs.md) — which servers a person is in, who is in a server, and the audit, activity and error logs
- [Delete a server](server-deletion.md) — one page that removes a server's data, its commands, and the bot
- [Scale Architecture](scale-architecture.md) — the D1 size plan: retention, DO rate limiter, DLQ, later phases
- [Server Browser](server-browser.md) — the opt-in public directory at `/servers`
- [Game](game.md) — the hidden-agent round for a voice channel, played in the Activity
- [Command sync](command-sync.md) — slash commands reach Discord by themselves after a deploy
- [Command access](command-access.md) — permission levels plus role rules for who can run a command
- [The /help command](help-command.md) — what every member sees when they ask what the bot does
- [Member Rooms](managed-channels.md) — self-service channels members create, run and outlive
- [Statistics](stats.md) — the admin Statistics page: its four tabs, and the Voice tab that replaced the VC activity page
- [Automation templates](automation-templates.md) — ready-made automations an admin can start from; created switched off
- [Set channel topic](set-channel-topic.md) — the automation action that lets a command change a channel's topic
- [Site traffic](site-traffic.md) — the superadmin page that counts views of the public pages, with nothing stored per visitor
- [Shiritori](shiritori.md) — the word chain: an always-on channel, and `/play shiritori` rounds
- [Recorder agent](recorder-agent.md) — the downloadable agent that records a voice channel on the owner's machine: per-speaker tracks, clean-up, captions, video, and the server protocol
- [Timebox](timebox.md) — focus and break timers, alone or for a voice channel, with an optional self-deafen
- [Activity](activity.md) — SpaceBot as a Discord Activity: sign-in, where it runs, and the module switch
- [Release Rooms](release-rooms.md) — voice rooms that need a signed release, with a green room, a screening room and an optional recording agent
- [Quorum](quorum.md) — one-command yes/no decisions that close themselves and post an owned result
- [Automation time windows](automation-time-windows.md) — fire an automation only inside (or outside) hours and weekdays
- [Voice channel threshold trigger](automation-voice-threshold.md) — fire an automation once when a voice channel reaches N people
- [Oldest](oldest.md) — `/oldest`: who has been on Discord, or in the server, the longest
- [Topic](topic.md) — `/topic`: random conversation starters; optionally sets the voice channel status
- [Personality tests](personality.md) — `/personality`: links to free online personality tests, with the ones a server picks
- [Member content](member-content.md) — `/about`: a role-gated piece of content each member sets and clears, read by the bot and `GET /api/v1/member-content`

- [Observances](observances.md) — a historical day posted as it happened, on its anniversary
- [Durable message purge](message-purge.md) — deleting a user's messages across every channel in bounded batches that fit the request limit
- [Dirac interface plan](dirac-interface-plan.md) — plan, not implemented: SpaceBot as an interface to Dirac

## Operations

- [Secrets](secrets.md) — where secrets really come from (environment fallback vs Secret Manager)
- [Querying production](production-queries.md) — read-only `bun run db:query` against production D1
- [Data retention](data-retention.md) — what is kept forever, what is pruned, and why
- [Observability](observability.md) — structured logging and telemetry
- [Alerting](alerts.md) — alert routing for critical issues
- [Grafana dashboards](grafana/README.md) — dashboard assets
- [HTTP/3 on Cloudflare](http3.md) — enabling and verifying HTTP/3
- [Asset optimization](assets.md) — image/asset audit

## Guides

- [Tutorials](tutorials.md) — walkthroughs and how-tos

---

_These docs are rendered on the main site at
[spacebot.starspace.group/docs/dev](https://spacebot.starspace.group/docs/dev),
built at deploy time from this `docs/` folder._
