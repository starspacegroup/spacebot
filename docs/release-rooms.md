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
- Signatures kept as evidence: who signed, the exact text shown, electronic-signature consent, a copy for the signer and the owner. See `docs/release-evidence.md`.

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

Each speaker's track gets a light cleanup before captions or any mixdown: a high-pass filter near 80 Hz for rumble, noise reduction, a peak limiter, and two-pass loudness normalisation to -14 LUFS. The raw track is kept. The settings and the exact filter chain are in `docs/recorder-agent.md`.

## Branding and scenes

A server has one **brand** that decides how its recorded videos look: colours, a font, an optional logo and background image, and three scenes drawn with layers. The owner designs it on the Release Rooms page under **Branding and scenes** (`/admin/<server>/releases/brand`). With nothing saved, the videos look as they did before this existed. The contract between the editor, the API and the recorder agent's renderer is `docs/release-brand-spec.md`.

- **Scenes.** _Intro_ and _Outro_ are cards of 1 to 10 seconds; _Main_ is drawn over the speakers for the whole video. The first look is an intro with the session title and date, and an outro that says "Recorded with SpaceBot".
- **Layers.** Each scene holds up to 12 layers of three kinds: text (with the tokens `{title}`, `{date}` and `{brand}`), image, and box. Positions are percent of the picture, and a layer can have a separate place for 9:16 video. Text size is a percent of the picture height, so the editor's preview matches the video.
- **Images.** PNG, JPEG or WebP, at most 1 MB and 4096 px, 20 a server. The editor shrinks big pictures in the browser before upload. SVG and GIF are refused. The Discord server icon can be copied in with one button. Images are stored in D1 as base64 (`release_assets`) because the app has no object storage.
- **Editor.** A preview canvas you drag on: click to select, drag to move, drag a corner to resize, arrow keys to nudge (1%, or 10% with Shift), Delete to remove, Ctrl+Z and Ctrl+Shift+Z for undo and redo. Layers snap to the middle, the thirds and a 4% margin (hold Alt to turn that off). There is a warning before leaving with unsaved changes, and **Reset to default** returns to the first look and keeps the images.
- **Safety.** Every save goes through `normalizeBrand`, which clamps numbers, drops unknown keys, checks colours and caps layers, so a stored brand is always safe to draw. The editor's actions check that the caller administers the server, the upload type comes from the file's bytes and not the browser's claim, and deleting an image clears every place the saved brand used it.
- **For the agent.** `GET /api/recorder/agent/sessions/:sid/brand` returns the normalised spec and the image list, and `GET /api/recorder/agent/assets/:id` returns an image's bytes (another server's image is a 404). The agent saves both into the session folder and renders offline. Nothing about branding is charged for.

Code: `src/lib/releases/brand.ts` (the spec, normalising, image checks), `src/lib/releases/brand-editor.ts` (snapping, resize, undo, no DOM), `src/lib/db/brand.ts` (storage), and the editor page under `src/routes/admin/[serverId]/releases/brand/`. Tests: `src/tests/release-brand*.test.ts`. The page itself is compiled by a test but not rendered in one, because the test runner has no browser.

## YouTube

A server owner can connect a YouTube channel and publish the recorded videos to it. The page is `/admin/<server>/releases/youtube` (linked from the Releases page and from each release page). Only a full administrator of the server can use it. Everything in this section was tested against a fake Google. No test or check ever talked to real Google.

### What the owner sees

- **A connection card.** Connect with Google, then pick the channel in Google's own chooser. Each connected channel shows its name, a default badge and a status. The owner can make another channel the default, reconnect, or disconnect (the token is revoked at Google and the row is deleted; videos already on YouTube stay). If Google ever refuses the stored permission (`invalid_grant`), the channel shows "Needs reconnecting" and nothing is uploaded to it until the owner connects again.
- **Defaults.** Title and description templates (tokens `{title}` `{date}` `{server}` `{speakers}` `{duration}` `{release_url}`), tags (500 characters in all), category, privacy, a scheduled time (only for a private video), an explicit made-for-kids answer (there is no default, the owner must choose), embeddable, public statistics, license, notify subscribers, languages, a playlist (choose one, or make a new one), a thumbnail (a PNG or JPEG up to 2 MB, or a frame taken at a chosen second, 5 by default), the caption track from the SRT, and which outputs go (16:9 and 9:16 independently). A live preview shows the texts for a sample session.
- **A per-session publish form.** The youtube page lists the 8 most recent sessions that have rendered videos. Each one opens a form that is pre-filled from the defaults and shows who is in the video and that each of them signed the release. Pressing Publish is the approval. Nothing is uploaded before it.
- **Automatic upload.** One switch, off by default. When it is on, the finished videos of a new session are approved with the saved defaults, without asking. The page warns that this publishes recordings without a second look.
- **History.** Each upload shows its status and progress. Actions: edit title, description, tags, category, privacy and schedule on YouTube; change privacy; add to a playlist; delete from YouTube (a second confirm step); retry a failed upload; cancel a queued or running one; remove the row.
- **Limits, shown plainly.** The page shows the daily upload bucket and the rest of the quota (below), and says that the owner's own Google project holds that quota.

### What is kept, and where

The refresh token is encrypted with AES-GCM (key `YOUTUBE_TOKEN_KEY`, the channel id is bound in as authenticated data) in `youtube_connections`. A short-lived access token is cached the same way. The browser never sees either token, and neither does the agent's log. The agent receives only a short-lived access token for one approved upload (below). Video bytes never go to SpaceBot: they go from the agent to YouTube. A chosen thumbnail is the one exception, kept in `youtube_thumbs` (base64 in pieces, because a D1 row holds at most 2 MB) until the upload is finished.

Every action writes a `release_audit` row (`youtube_connected`, `youtube_disconnected`, `youtube_default_set`, `youtube_publish_approved`, `youtube_publish_auto_approved`, `youtube_upload_done`, `youtube_upload_failed`, `youtube_upload_cancelled`, `youtube_video_updated`, `youtube_video_deleted`, `youtube_upload_retried`, `youtube_row_removed`) with no secret in it. Minting a token for the agent is not audited. Publishing is rate limited per server (30 approvals an hour, 20 waiting at once).

### The connection (OAuth)

Authorization-code flow with PKCE (S256). The `state` is signed (HMAC with the session secret), lasts 10 minutes, and carries the admin's user id, the server id and the PKCE challenge. The verifier lives only in an HttpOnly cookie (`yt_pkce`, path `/api/youtube`). The callback checks the signature, the cookie, that the signed-in user is the one in the state, and that the user is still a full administrator of that server. It asks for `access_type=offline`, `prompt=consent` and `include_granted_scopes=false`. If the YouTube permission was unticked, or Google sent no refresh token, or the account has no channel, the new grant is revoked at once and nothing is stored.

**Scope: `https://www.googleapis.com/auth/youtube.force-ssl`, and only that.** Google's reference pages list it as accepted by `videos.insert`, `videos.update`, `videos.delete`, `thumbnails.set`, `playlists.list` and `.insert`, `playlistItems.insert` and `channels.list`, and `captions.insert` accepts only `youtube.force-ssl` (or `youtubepartner`). A narrower `youtube.upload` scope would cover the upload but not edit, delete, playlists or captions. Source: the "Authorization" section of each method page under https://developers.google.com/youtube/v3/docs/ .

### What the deployer must do

In Google Cloud (https://console.cloud.google.com/):

1. Create a project (or choose one) for SpaceBot.
2. APIs and Services, Library: enable **YouTube Data API v3**.
3. APIs and Services, OAuth consent screen (Google Auth Platform): choose External, fill in the app name, support email and the developer email. Add the scope `https://www.googleapis.com/auth/youtube.force-ssl` under Data Access.
4. Create credentials, OAuth client ID, application type **Web application**. Under Authorized redirect URIs add exactly `https://<your SpaceBot origin>/api/youtube/callback`. Copy the client id and the client secret.
5. While the consent screen is in Testing, add every Google account that will connect as a test user (see caveat b).
6. For public use, publish the consent screen and complete Google's OAuth verification, because `youtube.force-ssl` is a sensitive scope (see caveat b).

In Cloudflare, for the Pages project (production, and preview if used):

```
openssl rand -base64 32          # prints the key for YOUTUBE_TOKEN_KEY (32 bytes)
wrangler pages secret put GOOGLE_CLIENT_ID
wrangler pages secret put GOOGLE_CLIENT_SECRET
wrangler pages secret put YOUTUBE_TOKEN_KEY
```

Then deploy again so the new secrets are live. Until all three exist, the page says plainly that YouTube is not set up and shows these steps. Keep a copy of `YOUTUBE_TOKEN_KEY`: if it is lost or changed, the stored tokens cannot be read and each channel must be connected again.

### Things to know (checked against Google's pages on 2026-12-13)

(a) **Unverified projects and private videos: this no longer applies.** Since 28 July 2020 an API project that had not passed Google's audit had every upload locked to private. The revision history (https://developers.google.com/youtube/v3/revision_history) says that on 2 November 2026 this stopped: videos from `videos.insert` in unverified projects "are no longer restricted to private viewing mode". The `videos` reference (https://developers.google.com/youtube/v3/docs/videos, `privacyStatus`) and the upload guide (https://developers.google.com/youtube/v3/guides/uploading_a_video, "You don't need an API Compliance Audit to upload `public` or `unlisted` videos") agree. The 2020 text is only history. A deployer who reads older advice about it should ignore it.

(b) **Testing mode and verification.** A project whose consent screen is in Testing is limited to 100 test users, and an authorization from a test user expires after seven days, refresh token included (https://support.google.com/cloud/answer/15549945 and https://developers.google.com/identity/protocols/oauth2 , "refresh token expiring in 7 days"). A channel connected under Testing therefore needs connecting again every week: the page shows "Needs reconnecting" and uploads stop until then. Beyond that, an unverified app that uses a sensitive scope shows Google's warning screen and is capped at 100 new users until it is verified. Google also drops a refresh token after 6 months of no use and keeps at most 100 per account per client. For real use, publish the consent screen and complete verification.

(c) **Quota.** The old figure of about 1,600 units for one upload is out of date. The page https://developers.google.com/youtube/v3/determine_quota_cost says `videos.insert` has its own bucket of 100 per day, one unit a call, and "10,000 units per day combined for all other endpoints". The revision history records the change: 4 December 2025 (upload cost from about 1,600 to about 100 units) and 1 June 2026 (`videos.insert` and `search.list` charged to separate buckets). So a project can make 100 uploads a day, and the rest of the quota is spent on: `videos.update` 50, `videos.delete` 50, `thumbnails.set` 50, `playlistItems.insert` 50, `playlists.insert` 50, `captions.insert` 400, `playlists.list` 1, `channels.list` 1. A video with a thumbnail, a caption track and a playlist uses 500 units of the 10,000 pool, so about 20 such videos a day. Quota resets at midnight Pacific Time. It belongs to the deployer's Google project and is shared by every server that uses this SpaceBot. A quota error is shown to the owner as "quota used up", and the agent reports it as a failed upload that can be retried tomorrow.

(d) **Custom thumbnails need a verified channel.** https://support.google.com/youtube/answer/72431 says a custom thumbnail needs a verified YouTube account. `thumbnails.set` (https://developers.google.com/youtube/v3/docs/thumbnails/set) takes image/jpeg or image/png up to 50 MiB (2 MiB in the Movies category). SpaceBot accepts at most 2 MB. If the channel is not verified, the video is still uploaded: the thumbnail failure is shown on the upload as a note, and the owner can set one by hand.

(e) **Made for kids.** YouTube requires a made-for-kids answer for each video or channel and warns of US legal consequences for a wrong one (https://support.google.com/youtube/answer/9527654). The claim that the API refuses an upload when the field is missing could not be confirmed on any current Google page. SpaceBot does not depend on it: the form has no default and will not save or publish without an explicit yes or no, and the agent always sends `selfDeclaredMadeForKids`.

Other limits SpaceBot enforces because the API does: title 100 characters with no `<` or `>`, description 5,000 bytes (stricter than Google's 5,000 characters), tags 500 characters in all (a tag with a space counts 2 more), a schedule only on a private video that was never published, and captions up to 20 MiB.

### Protocol for the agent

All under `/api/recorder/agent/youtube`, with the agent's Bearer token. Every route is scoped to the agent's own server and to uploads that a host approved for that agent; anything else is a 404.

| Call                          | Does                                                                                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /pending`                | The approved uploads for this agent: the rendered title and description, and every setting. Cancelled ones are not listed. One that went quiet for 10 minutes while uploading is listed again.                                             |
| `POST /token` `{ upload_id }` | `{ access_token, expires_at, expires_in }` and nothing else. 404 for an upload that is not this agent's, 409 when it is cancelled or the channel needs reconnecting (`code: needs_reconnect`), 503 when not set up, 502 when Google fails. |
| `POST /uploads/:id/status`    | `{ status: 'uploading'\|'processing'\|'done'\|'failed'\|'cancelled', bytes_sent?, bytes_total?, video_id?, error? }`. Forward only. Reply `{ ok, cancel }`: `cancel: true` means the host cancelled and the agent must stop.               |
| `GET /uploads/:id/thumbnail`  | The thumbnail the host chose, as raw bytes.                                                                                                                                                                                                |

Code: `src/lib/youtube/` (pure: settings and templates, crypto, signed state, Google client, status rules), `src/lib/db/youtube.ts`, `src/lib/server/youtube-service.ts`, `src/routes/api/youtube/callback/`, `src/routes/api/recorder/agent/youtube/`, `src/routes/admin/[serverId]/releases/youtube/`. Tests: `src/tests/youtube-*.test.ts` and `src/tests/recorder-agent-youtube.test.ts`.

## What is stored

| Table                                                                          | Holds                                                                                             |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `release_settings`                                                             | The switch, host roles, host channel, notifications, retention.                                   |
| `releases`, `release_versions`, `release_rooms`                                | The rules, every version of the text (with a hash), and the gated channels.                       |
| `release_signatures`                                                           | Who signed which version, when, how, the answers, and any revocation.                             |
| `release_invites`, `release_sessions`, `release_admissions`                    | Invites, sessions, and where each guest stands in the waiting rooms.                              |
| `release_audit`                                                                | A history of signing, admitting, declining, revoking and sessions.                                |
| `recorder_agents`, `recorder_jobs`, `recorder_events`, `recorder_artifacts`    | Agents (token hash only), the job queue, what agents report, and file names.                      |
| `release_brand`, `release_assets`                                              | A server's brand (one JSON spec) and its uploaded images.                                         |
| `youtube_connections`, `youtube_settings`, `youtube_uploads`, `youtube_thumbs` | Connected channels (tokens encrypted), defaults, the upload queue and history, chosen thumbnails. |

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

## What costs money, and who pays (decided 2026-12-13)

This follows SpaceBot's whole pricing model (workspace `planning/PRICING.md`, decided 2026-12-13):
no plans, no subscriptions, no base fee. A server pays only for services that cost SpaceBot money
each time they run, at SpaceBot's cost plus 20%. Using your own recording agent (recording, local
transcription, cleanup, video, YouTube upload) costs SpaceBot nothing and is free.

- **Metered today:** hosted transcription (Workers AI `whisper-large-v3-turbo`, $0.0005 per audio
  minute at cost; checked on developers.cloudflare.com 2026-12-13). Each use is one row in
  `usage_events` with our cost and the price in millionths of a dollar (`src/lib/db/usage.ts`,
  `UNIT_COST`).
- **Recorded, not gated:** the Workers AI features outside Release Rooms (assistant chat, event
  images, listing and idea drafts) are shadow-metered in the same table so real spend is visible
  on the superadmin "Usage and spend" page. They need no switch and are never refused for cost.
- **Switch and cap:** `usage_accounts` holds `enabled` (default off) and a monthly cap (default
  $5). Hosted transcription answers HTTP 402 when the server is not switched on or has reached
  the cap this month (UTC). The owner sets the cap on the Releases page; only a SpaceBot
  superadmin can switch a server on, until servers have a way to pay. The server's "Usage and
  billing" page (`/admin/[serverId]/billing`) shows the same switch, cap and spend.
- **Not built:** collecting payment. Nothing charges anyone yet. The expected shape is prepaid
  credit or one invoice of the month's metered total, because charging fractions of a cent one by
  one is not workable with a card processor. The payment processor is still an open decision in
  the workspace `planning/DECISIONS.md`.
