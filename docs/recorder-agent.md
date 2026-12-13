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
3. **Clean-up.** Per speaker: `highpass=f=80`, `afftdn=nr=11:nf=-50`, then two-pass `loudnorm`
   to -16 LUFS, -1.5 dBTP, LRA 11 (job settings `enhance`, `target_lufs`). The raw track is
   kept; the cleaned one is a separate FLAC.
4. **Transcribe.** `none`, `local` (faster-whisper) or `spacebot` (audio chunks to this
   server). Words from all speakers merge into captions (42 chars, 2 lines, 6 s, breaks at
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
target_lufs?: number (default -16) }`.

The tests run the agent against `scripts/recorder-agent/testing/fake-server.mjs`, a small
node server that implements exactly this table.

## Verified on real audio (2026-12-12)

One real run, one speaker, 61 seconds: the agent joined a private voice channel from the gateway VM, recorded the roster speaker through Discord's end-to-end encryption (17 speech intervals, 0 other speakers), and the files were processed on a desktop.

- Cleanup took the track from -17.7 LUFS to -16.7 LUFS (target -16), with a -1.5 dB peak.
- Captions came from faster-whisper `base.en` on the CPU: 31 words, with timings that match the speech intervals.
- The 16:9 and 9:16 videos render in about 7 seconds each for a minute of audio (plus a 3 second title card and a 3 second outro).

Two things this run found:

- The transcribe script used to give faster-whisper a file path, which needs PyAV, and the newest PyAV does not match faster-whisper 1.2.1. The script now decodes with ffmpeg, which the agent needs anyway.
- With a GPU driver but no CUDA libraries, `--device auto` fails with `libcublas.so.12`. Pass `--device cpu --compute-type int8` through `transcribe.command`, or install the CUDA libraries.

Not yet verified: more than one speaker at once, hosted transcription, and a recording longer than a few minutes.

## Local files

`~/.config/spacebot-recorder/config.yaml` holds the server URL and the _names_ of the
environment variables that hold the tokens. Tokens are never written to disk by the agent,
never taken as flags, and masked in all output.

## Tests

`bunx vitest run src/tests/recorder-agent-*.test.ts`. They use a fake voice source and the
fake server, so they need neither Discord nor the network; the render tests build real
tracks, render a 20 second video in both aspect ratios with ffmpeg, and check frames for the
speaking ring, waveform, captions and title card.
