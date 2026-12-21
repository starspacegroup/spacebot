# Recorder agent

The recorder agent is a downloadable Node program (`scripts/recorder-agent/`, run with
Node 22+, not bun) that a server owner runs on their own machine. It joins a voice channel
with the owner's own Discord bot, records each speaker to a separate track, cleans the
audio, transcribes it, and renders a captioned video. Full instructions are in
[scripts/recorder-agent/README.md](../scripts/recorder-agent/README.md); this page is the
summary and the protocol the server side implements.

## What it does

1. **Capture.** Joins muted (nickname untouched) with DAVE end-to-end encryption on. For each
   speaker it writes an Ogg Opus file on one session timeline: packets at their arrival
   time, gaps filled with Opus silence, same start and length for every track. It also keeps
   speaking intervals (gaps under 600 ms merged) for the manifest.
2. **Consent gate.** Only people in the server's cleared roster are recorded. The agent does
   not subscribe to anyone else's audio and reports `speaker_skipped`.
3. **Clean-up (and optional polish).** Per speaker: `highpass=f=80`, `afftdn=nr=20:nf=-45:tn=1`,
   a peak limiter at -10.5 dBFS, then two-pass `loudnorm` to -14 LUFS, -1.5 dBTP, LRA 11 (job
   settings `enhance`, `polish`, `target_lufs`). `polish: true` (off by default: it sounded worse
   to David) adds a vocal EQ, a split-band de-esser, a gentle expander and compressor. The raw track is kept; the
   processed one is a separate FLAC. The exact chain and how it was tuned are in
   `scripts/recorder-agent/README.md` ("Voice clean-up").
4. **Transcribe.** `none`, `local` (faster-whisper, `model: auto`: large-v3 on an NVIDIA GPU,
   `small` on a CPU; one process and one model load for all chunks; names and terms from
   `transcribe.vocabulary`, the speakers and the title go to the engine as a prompt) or
   `spacebot` (audio chunks to this server). See "Transcription accuracy" below. Words from all speakers merge into captions (42 chars, 2 lines, 6 s, breaks at
   pauses over 700 ms and speaker changes).
5. **Render.** ffmpeg only: `video-16x9.mp4`, `video-9x16.mp4`, `audio-mix.mp3`.

Audio never leaves the owner's machine unless they set `transcribe.provider: spacebot` in
their own config, which sends chunks of at most about 10 minutes to the transcribe endpoint
below; the server must keep nothing. A job asking for `spacebot` is ignored on an agent
whose config does not say so.

## Protocol (agent to server)

HTTPS JSON. Every request carries `Authorization: Bearer <agent_token>`. All paths are under
`/api/recorder/agent`. The agent tolerates the server being down: it keeps recording and
queues `events`, job `status` and `artifacts` posts on disk, sending them later in order.
It retries 5xx, 429 and network errors with backoff; a 4xx other than 401, 403, 408, 429 drops
that queued entry so one bad entry cannot block the rest.

| Call                                         | Body or reply                                                                                                                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /poll`                                  | Heartbeat, every 5 s while recording and 15 s idle. Reply `{ agent: { id, name }, jobs: [ { id, type: 'start'\|'stop', session_id, guild_id, channel_id, title, speakers_hint?, settings } ] }`                 |
| `POST /jobs/:id/status`                      | `{ status: 'running'\|'done'\|'failed', detail? }`                                                                                                                                                              |
| `GET /sessions/:sid/roster`                  | `{ session_id, users: [ { user_id, name, avatar_url } ], release_version_ids? }`: people with a valid signature right now. Fetched at start, every 10 s, and when an unknown person starts talking              |
| `POST /sessions/:sid/events`                 | `{ events: [ { type, user_id?, at, detail? } ] }`, batches of up to 100. `type` is one of `agent_joined`, `agent_left`, `speaker_started`, `speaker_skipped`, `recording_started`, `recording_stopped`, `error` |
| `POST /sessions/:sid/transcribe?language=en` | Raw body `audio/ogg` (or `audio/wav`), at most 25 MB. Reply `{ words: [ { word, start, end } ], text }`, seconds relative to the chunk                                                                          |
| `POST /sessions/:sid/artifacts`              | `{ files: [ { name, bytes, kind } ] }`: metadata only. `kind` is `track` (cleaned), `track_raw`, `transcript`, `captions`, `manifest`, `video16x9`, `video9x16`, `audio`                                        |

`settings` on a job: `{ transcribe: 'none'|'local'|'spacebot', language: 'en', template: 'default',
outputs: ['video16x9','video9x16','audio'], retention_days, enhance?: boolean (default true),
polish?: boolean (default false), target_lufs?: number (default -14) }`.

The tests run the agent against `scripts/recorder-agent/testing/fake-server.mjs`, a small
node server that implements exactly this table.

## Verified on real audio (2026-12-12)

One real run, one speaker, 61 seconds: the agent joined a private voice channel from the gateway VM, recorded the roster speaker through Discord's end-to-end encryption (17 speech intervals, 0 other speakers), and the files were processed on a desktop.

- Cleanup took the track from -17.7 LUFS to -16.7 LUFS (target -16), with a -1.5 dB peak.
- Captions came from faster-whisper `base.en` on the CPU: 31 words, with timings that match the speech intervals.
- The 16:9 and 9:16 videos render in about 7 seconds each for a minute of audio (plus a 3 second title card and a 3 second outro).

Two things this run found:

- The transcribe script used to give faster-whisper a file path, which needs PyAV, and the newest PyAV does not match faster-whisper 1.2.1. The script now decodes with ffmpeg, which the agent needs anyway.
- With a GPU driver but no CUDA 12 libraries, `--device auto` failed with `libcublas.so.12` (only at the first encode). The script now loads the pip packages `nvidia-cublas-cu12` and `nvidia-cudnn-cu12` itself and, if the GPU still fails, carries on on the CPU.

Not yet verified: more than one speaker at once, hosted transcription, and a recording longer than a few minutes.

## Branding

`render` draws the server owner's brand (colours, font, logo, background picture, and layers on
the intro, main and outro scenes). The contract with the server and the editor is
[release-brand-spec.md](release-brand-spec.md). The agent side:

- With an agent token in the environment and a session id, `render` calls
  `GET /api/recorder/agent/sessions/{sid}/brand` once, then `GET /api/recorder/agent/assets/{id}`
  for each picture the brand uses (1 MB each, PNG/JPEG/WebP, bytes verified). It writes
  `<session>/brand/brand.json` and `<session>/brand/assets/<id>.<ext>` and renders from those files.
- Offline it uses `<session>/brand/` if present, else the default look. A failed fetch is a warning.
- `render --brand <file-or-dir>` renders a local brand and skips the server;
  `render --no-brand` ignores both the server and the saved copy.
- Precedence: built-in defaults, then the brand, then the keys the owner's own template file sets.
- The static pictures are cached by a fingerprint that includes the brand and every picture's
  bytes, so a changed logo re-renders segments kept from an earlier run.
- An intro or outro with exactly the default layers is drawn as before from the template, so a
  server that never set a brand looks the same as it always did.
- Text layers are wrapped with the font's own glyph widths, clipped to their rectangle, and
  passed to ffmpeg as text files with expansion off.

Details and the sample brand are in the README ("Branding").

## YouTube

The agent uploads the finished videos to YouTube when a host has approved them on the SpaceBot
page. Nothing is uploaded before approval. The video goes straight from the agent to YouTube
(Google's resumable upload); SpaceBot never receives it. See "YouTube" in `release-rooms.md`
for what the owner sees, the Google Cloud setup and Google's limits.

- **While running.** The runner asks `GET /youtube/pending` after each poll. For each approved upload
  it finds the file in the session folder (`video-16x9.mp4` or `video-9x16.mp4`; the audio mix
  is never uploaded), asks `POST /youtube/token` for a short-lived access token (and asks again
  five minutes before it expires), and sends the file in chunks of `youtube.chunk_mb` (default 8,
  always a multiple of 256 KiB; the file is read one chunk at a time, never whole). It reports
  `uploading` with progress, then `processing` with the video id, then `done`.
- **Resuming.** A dropped connection, a 5xx or a network error is retried with a growing wait. The
  agent asks YouTube how many bytes it has (`Content-Range: bytes */total`) and sends the rest. A 308 that
  keeps part of a chunk is honoured. A 404 or 410 on the session address starts a new upload. After a
  restart the agent goes on from the session address saved in `.youtube-<id>.json` (mode 0600, in
  the session folder, deleted when the upload is done).
- **After the upload.** The thumbnail (the host's picture, or a frame at the chosen second, taken
  with ffmpeg), the caption track from `captions.srt`, and the playlist. A failure of one of these
  is a note on the upload, not a failed upload.
- **Cancelling.** If the host cancels, the next status reply says so and the agent stops.
- **Secrets.** The access token is added to the log redactor (`ya29.` tokens and `upload_id=`
  values are masked), never written to disk, and never put in a status message.

```
spacebot-recorder upload <session-dir> [--output video16x9|video9x16] [--dry-run]
```

Uploads what is approved for that session folder now, without the runner. `--dry-run` lists what
would be sent and sends nothing (no token is requested, no status is reported). It prints "Nothing
is approved" when the host has not approved anything, and exits 1 if any upload failed.

Config (both optional):

```yaml
youtube:
    enabled: true # false stops the runner from polling for uploads
    chunk_mb: 8 # 0.25 to 256, rounded to a multiple of 256 KiB
```

Tests: `src/tests/recorder-agent-youtube.test.ts` runs the uploader against a fake YouTube on a
local port (`src/tests/helpers/fake-youtube.ts`): chunking, resume after a dropped connection,
308 answers, 5xx retries, a 401 with a new token, an expired session, and a 96 MiB sparse file
checked to be read in 2 MiB pieces. No test talks to Google.

## Local files

`~/.config/spacebot-recorder/config.yaml` holds the server URL and the _names_ of the
environment variables that hold the tokens. Tokens are never written to disk by the agent,
never taken as flags, and masked in all output.

## Tests

`bunx vitest run src/tests/recorder-agent-*.test.ts`. They use a fake voice source and the
fake server, so they need neither Discord nor the network; the render tests build real
tracks, render a 20 second video in both aspect ratios with ffmpeg, and check frames for the
speaking ring, waveform, captions and title card.

## Transcription accuracy (measured 2026-12-13)

Scored against known text: 24 sentences read by two cloned TTS voices (about 4 minutes), laid on a
timeline with gaps, quiet and loud phrases (0 to -24 dB), room noise, then Opus at 24 and 32 kbps,
three sessions with different seeds, plus tracks of pure noise to check for invented words. Word
error rate (WER) is substitutions + deletions + insertions over reference words, text normalised
(case, punctuation, numbers). It is synthetic speech: it ranks configurations, it does not
predict a real WER. One real 61 s clip was compared by eye only (no reference).

| Configuration (GPU unless noted)         | WER  | Deleted words | Notes                              |
| ---------------------------------------- | ---- | ------------- | ---------------------------------- |
| large-v3, raw track, no level step       | 7.9% | 65            | quiet phrases vanish               |
| large-v3, raw + level step (the default) | 2.2% | 1             |                                    |
| large-v3, cleaned track (old chain)      | 2.6% | 0             |                                    |
| large-v3, cleaned (new chain, no polish) | 2.7% | 7             |                                    |
| large-v3, cleaned (new chain, polish)    | 3.0% | 7             |                                    |
| large-v3-turbo, raw + level              | 2.3% | 1             | faster, about the same             |
| small, raw + level                       | 3.6% | 1             |                                    |
| medium, raw + level                      | 4.1% | 2             | not better than small here         |
| distil-large-v3, raw + level             | 5.6% | 14            | worst, drops words                 |
| large-v3 + owner vocabulary              | 1.4% | 1             | 57 of 60 names/terms vs 53 without |
| small on the CPU (int8), raw + level     | 3.5% | 0             | one session only                   |

Names and jargon: speaker names plus the title alone changed nothing measurable (49/60 against
53/60 terms, within noise). An owner list of the real terms raised it to 57/60. Pure noise, hum
with clicks, digital silence: 0 invented words in every configuration, with or without a prompt.

What the level step is: `dynaudnorm=f=250:g=11:p=0.9:m=20` on the raw track while it is cut into
chunks. Word timings move by about 10 ms (median) against the unfiltered track.

Speed (RTX 3060, one speaker, 61 s): model load 7 s from the disk cache (15 s on the first run
after the files are cached; the download itself is about 3 GB), then 3 s for the clip. On the
CPU, `small` int8 took about 40 s for the same clip, measured while the machine was heavily
loaded. Not measured: a recording longer than a few minutes, `medium` on the CPU, other GPUs,
non-English speech, several people talking over each other, and Windows or macOS.
