# Release Rooms

Voice rooms that need a signed release before anyone can join. A server can add a screening room and a green room in front of the main room, and can record the show from its own computer.

It is off by default, in two places: the Release Rooms switch (Admin → Release Rooms) and the `/release` command (Admin → Commands). Nothing is locked until a release has rooms and is on.

The design record is in the workspace plan (`planning/RELEASE_ROOMS_PLAN.md`). This page says how it works.

## What a server owner gets

- Several releases per server (up to 10). Each has its own text, rules, rooms and signatures.
- Signing in Discord (`/release sign`, or the panel's button) or on the web (`/sign/<server>/<release>`). Methods: one click, typed name, or tick each clause (web only).
- Optional questions: legal name, email, a name to credit, a note, and an "18 or older" check with a minimum age.
- Rules for who must sign and who may sign: everyone, only some roles, everyone except some roles, or only people a host invites.
- How long a signature lasts: forever, some days, until a date, or until the text changes. And when people sign again: when the text changes, after a period, or when a new session starts.
- An optional screening room, an optional green room, and the main room. Hosts let guests on one by one (or all at once), or admission is automatic once a guest is cleared.
- Sessions: a host starts and ends the show. The main room can stay shut until a session is live.
- A host channel that hears about signatures, revocations and waiting guests, with buttons to approve, admit or decline.
- A signature list with CSV export, revoke, invites, and a history of what happened.

## How the gate works

There are two gates, and both have to agree.

1. **Discord permissions.** Saving the rooms closes each channel to `@everyone` and opens it to the role that goes with that room (signed, approved, or on air) and to the host roles. Only the View and Connect bits are touched. Everything else on the channel stays as it was. The bot makes the roles the first time they are needed.
2. **The join check.** The gateway reports every voice join and move. For a gated channel the app decides whether that member may be there. If not, the bot disconnects them and sends a DM that says why. A minute sweep checks everyone sitting in a gated room, so a revoked or expired signature, a role removed by hand, or a finished session takes effect within a minute.

The decision itself is a proved core: `dafny/ReleaseGate.dfy`, compiled to `src/lib/server/generated/release-gate-core.js` and wrapped by `src/lib/server/release-gate.ts`. It has 13 lemmas. The main ones:

- An unsigned member who must sign is never let in, in any room, unless they are a host.
- The main room is never open to someone who is not admitted, when there is a waiting room and admission is manual.
- A declined guest is never let in.
- A main room that needs a live session is never open without one.

Anything the code cannot read (a member who is not in the server, a failed lookup) counts as "not cleared".

## Roles the bot makes

For each release: `<name> · signed`, `<name> · approved` (only with a screening room) and `<name> · on air` (only with manual admission and a waiting room). They have no permissions. Their only effect is the channel overwrites above. Put the bot's role above them, and give it Manage Roles, Manage Channels and Move Members.

## Commands

One command, `/release`, off until the server turns it on.

| Subcommand                                                  | Who                       | What it does                                                                         |
| ----------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `sign [release]`                                            | everyone                  | Shows the release and lets you sign it.                                              |
| `status [release]`                                          | everyone                  | Says whether your signature counts.                                                  |
| `revoke [release] [user] [reason]`                          | you, or a host for anyone | Takes a signature back. A member can revoke their own only if the release allows it. |
| `invite user [release]`                                     | hosts                     | Lets someone sign an invite-only release, and DMs them.                              |
| `approve user` / `admit user` / `decline user`              | hosts                     | Moves a waiting guest on, or turns them away.                                        |
| `admit-all [release]`                                       | hosts                     | Admits everyone waiting.                                                             |
| `session-start [release] [title]` / `session-end [release]` | hosts                     | Opens and closes the show.                                                           |

A host is anyone with Manage Server or Administrator, or any role chosen on the Release Rooms page.

Every reply is private to whoever asked. The line a host action posts to the host channel is the one public exception.

## Recording

Recording is separate from signing and has its own safeguards.

- A release must say it **covers recording** before anything is recorded. Without that the recording agent's roster is empty, so it records nobody.
- The roster holds only members whose signature counts right now. Someone who has not signed is not recorded, and the agent reports that it skipped them.
- When a session starts with recording on, the bot posts the release's recording notice in the main room and sets the channel's voice status to "Recording".
- The roster is computed each time the agent asks, so a revoked signature drops the person from the next roster the agent fetches.

### The recording agent

A recording agent is a small program the owner runs on their own computer (`scripts/recorder-agent/`, set up in `docs/recorder-agent.md`). It has its own Discord bot token, joins the main room when SpaceBot tells it to, and records one track for each speaker. It makes the files on that computer: tracks, cleaned-up tracks, captions and videos. SpaceBot keeps the consent, the roster, the audit log and a list of file names. It never holds the audio.

Why the owner's machine: SpaceBot's own gateway runs on a 1 GB virtual machine, and a render needs far more. A recording run on the gateway VM captured and decoded per-speaker audio under Discord's end-to-end encryption, at about 6 KB per second of speech (about 22 MB per speaker-hour), but rendering and transcribing there is not practical.

The agent talks to SpaceBot over a small HTTPS API with a bearer token (`Authorization: Bearer sbra_…`):

| Route                                               | Purpose                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| `GET /api/recorder/agent/poll`                      | What to do now. Also the heartbeat.                              |
| `POST /api/recorder/agent/jobs/:id/status`          | `running`, `done` or `failed`.                                   |
| `GET /api/recorder/agent/sessions/:sid/roster`      | Who may be recorded.                                             |
| `POST /api/recorder/agent/sessions/:sid/events`     | What happened (joined, skipped someone, errors).                 |
| `POST /api/recorder/agent/sessions/:sid/transcribe` | Hosted captions, only if the release chose "Hosted by SpaceBot". |
| `POST /api/recorder/agent/sessions/:sid/artifacts`  | The names and sizes of the files it made.                        |

A token is shown once when the agent is made, and only its SHA-256 hash is stored. An agent can only reach sessions of releases that name it, in its own server. Revoking an agent drops its unfinished jobs.

### Voice cleanup

Each speaker's track gets a light cleanup before captions or any mixdown: a high-pass filter near 80 Hz for rumble, gentle noise reduction, and two-pass loudness normalisation to -16 LUFS. The raw track is kept. The settings and the exact filter chain are in `docs/recorder-agent.md`.

## Branding and scenes

A server has one **brand** that decides how its recorded videos look: colours, a font, an optional logo and background image, and three scenes drawn with layers. The owner designs it on the Release Rooms page under **Branding and scenes** (`/admin/<server>/releases/brand`). With nothing saved, the videos look as they did before this existed. The contract between the editor, the API and the recorder agent's renderer is `docs/release-brand-spec.md`.

- **Scenes.** _Intro_ and _Outro_ are cards of 1 to 10 seconds; _Main_ is drawn over the speakers for the whole video. The first look is an intro with the session title and date, and an outro that says "Recorded with SpaceBot".
- **Layers.** Each scene holds up to 12 layers of three kinds: text (with the tokens `{title}`, `{date}` and `{brand}`), image, and box. Positions are percent of the picture, and a layer can have a separate place for 9:16 video. Text size is a percent of the picture height, so the editor's preview matches the video.
- **Images.** PNG, JPEG or WebP, at most 1 MB and 4096 px, 20 a server. The editor shrinks big pictures in the browser before upload. SVG and GIF are refused. The Discord server icon can be copied in with one button. Images are stored in D1 as base64 (`release_assets`) because the app has no object storage.
- **Editor.** A preview canvas you drag on: click to select, drag to move, drag a corner to resize, arrow keys to nudge (1%, or 10% with Shift), Delete to remove, Ctrl+Z and Ctrl+Shift+Z for undo and redo. Layers snap to the middle, the thirds and a 4% margin (hold Alt to turn that off). There is a warning before leaving with unsaved changes, and **Reset to default** returns to the first look and keeps the images.
- **Safety.** Every save goes through `normalizeBrand`, which clamps numbers, drops unknown keys, checks colours and caps layers, so a stored brand is always safe to draw. The editor's actions check that the caller administers the server, the upload type comes from the file's bytes and not the browser's claim, and deleting an image clears every place the saved brand used it.
- **For the agent.** `GET /api/recorder/agent/sessions/:sid/brand` returns the normalised spec and the image list, and `GET /api/recorder/agent/assets/:id` returns an image's bytes (another server's image is a 404). The agent saves both into the session folder and renders offline. Nothing about branding is charged for.

Code: `src/lib/releases/brand.ts` (the spec, normalising, image checks), `src/lib/releases/brand-editor.ts` (snapping, resize, undo, no DOM), `src/lib/db/brand.ts` (storage), and the editor page under `src/routes/admin/[serverId]/releases/brand/`. Tests: `src/tests/release-brand*.test.ts`. The page itself is compiled by a test but not rendered in one, because the test runner has no browser.

## What is stored

| Table                                                                       | Holds                                                                        |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `release_settings`                                                          | The switch, host roles, host channel, notifications, retention.              |
| `releases`, `release_versions`, `release_rooms`                             | The rules, every version of the text (with a hash), and the gated channels.  |
| `release_signatures`                                                        | Who signed which version, when, how, the answers, and any revocation.        |
| `release_invites`, `release_sessions`, `release_admissions`                 | Invites, sessions, and where each guest stands in the waiting rooms.         |
| `release_audit`                                                             | A history of signing, admitting, declining, revoking and sessions.           |
| `recorder_agents`, `recorder_jobs`, `recorder_events`, `recorder_artifacts` | Agents (token hash only), the job queue, what agents report, and file names. |
| `release_brand`, `release_assets`                                           | A server's brand (one JSON spec) and its uploaded images.                    |

Old signatures are kept until the owner sets a retention period on the Release Rooms page (blank keeps them forever). With a period set, revoked and superseded signatures, and ones that expired, are deleted once they are older than it. The minute sweep does the deleting. A signature that still counts is never deleted. Download the CSV before deleting a release: deleting removes its signatures.

## What this is not

- It is not legal advice, and a click or a typed name is only as strong as the text above it. The owner is responsible for what the release says.
- It does not record anything by itself. Recording needs a recording agent on the owner's computer.
- It does not stop someone from recording their own screen.

## Not built yet

- Scheduled admission (let guests on at a set time) and screening before signing.
- A drawn signature.
- Hold music in the waiting rooms.
- A recorder that SpaceBot hosts (Cloudflare Containers can send and receive UDP, which a recorder needs, but nothing here runs it).
- Hosted transcription has not been run against the live Workers AI model. The route and the agent client are tested against fakes.

## Code map

| Path                                                | What                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------ |
| `dafny/ReleaseGate.dfy`                             | The proved entry rule.                                                         |
| `src/lib/releases/engine.ts`                        | Form checks, limits, expiry, who must and may sign.                            |
| `src/lib/db/releases.ts`, `src/lib/db/recorder.ts`  | Storage.                                                                       |
| `src/lib/server/release-gate.ts`                    | The Dafny core, wrapped.                                                       |
| `src/lib/server/release-service.ts`                 | Signing, the Discord gate, the join check, waiting rooms, sessions, the sweep. |
| `src/lib/server/release-commands.ts`                | `/release`, its buttons and the signing form.                                  |
| `src/routes/api/releases/[guildId]/join`            | The gateway's join check.                                                      |
| `src/routes/api/recorder/agent/**`                  | The recording agent API (including the brand and its images).                  |
| `src/lib/releases/brand*.ts`, `src/lib/db/brand.ts` | Branding: the spec, the editor's logic, storage.                               |
| `src/routes/admin/[serverId]/releases/**`           | Admin pages and CSV export.                                                    |
| `src/routes/sign/[guildId]/[releaseId]`             | The web signing page.                                                          |
| `scripts/recorder-agent/`                           | The recording agent.                                                           |
