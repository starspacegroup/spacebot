# SpaceBot recorder agent

A small program you run on **your own machine**. It joins a Discord voice channel with
**your own bot**, records each person to a separate track, cleans the audio, writes
captions, and renders a captioned video with a tile for every speaker. SpaceBot's
dashboard starts and stops it and shows who has signed the release; the recordings stay
on your disk.

```
dashboard "Start recording"  ->  your agent joins the channel  ->  per-speaker tracks
        ->  voice clean-up  ->  captions  ->  video-16x9.mp4, video-9x16.mp4, audio-mix.mp3
```

## Requirements

| What                                                                   | Why                                                                                                            |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Node.js 22 or newer                                                    | runs the agent (not bun)                                                                                       |
| ffmpeg 7 or newer, with libx264, libass, freetype, libmp3lame, libopus | clean-up, captions burn-in, video, mp3. `h264_nvenc` is optional (an NVIDIA GPU makes the final encode faster) |
| A TrueType font (DejaVu or Liberation Sans)                            | video text                                                                                                     |
| A Discord application with a bot (yours)                               | the agent joins as your bot                                                                                    |
| Python 3 and `pip install faster-whisper`                              | only for `local` transcription                                                                                 |

Install and check:

```sh
cd scripts/recorder-agent
npm install
node cli.mjs doctor
```

`doctor` checks the Node version, ffmpeg and its encoders and filters, whether NVENC
really works, the font, the Discord packages, faster-whisper, that both token variables
are set (it never prints them), and that the server answers. To get the `spacebot-recorder`
command on your PATH, run `npm link` in this folder; the examples below use it.

## Create your Discord bot

The agent never uses SpaceBot's bot. It uses a bot you own, so the audio stays between
Discord and your machine.

1. Open <https://discord.com/developers/applications> and choose **New Application**.
2. **Bot** tab: choose **Reset Token** and copy the token. Keep it secret; anyone who has it controls the bot.
   No privileged intents are needed (the agent uses Guilds and Guild Voice States, which are not privileged).
3. **OAuth2 > URL Generator**: scope `bot`; permissions **View Channels** and **Connect**. Nothing else.
   The finished invite URL ends in `permissions=1049600`. Open it and add the bot to your server.
4. On the voice channel (or its category), make sure the bot's role can **View Channel** and **Connect**.
   The bot joins muted (it never speaks) but not deafened (it has to hear), and never changes its nickname.

## Set it up

```sh
export SPACEBOT_AGENT_TOKEN=...   # from the SpaceBot dashboard, Recorder agents page
export DISCORD_BOT_TOKEN=...      # your bot token from step 2

spacebot-recorder init --server-url https://spacebot.starspace.group
spacebot-recorder doctor
```

`init` writes `~/.config/spacebot-recorder/config.yaml`. It takes flags and environment
variables only (nothing interactive). **Tokens are never stored in the file and never
accepted as flags**: the file holds the _names_ of the environment variables
(`agent_token_env`, `bot_token_env`), and the agent reads the values from the environment.
A config file with a token in it is refused.

```yaml
server_url: https://spacebot.starspace.group
agent_token_env: SPACEBOT_AGENT_TOKEN
bot_token_env: DISCORD_BOT_TOKEN
output_dir: ~/spacebot-recordings
transcribe:
    provider: auto # auto | none | local | spacebot
    language: en
    model: small # local only: small, medium, large-v3 ...
    # command: python3 "{script}" --audio "{audio}" --model "{model}" --language "{language}"
render:
    encoder: auto # auto | libx264 | h264_nvenc
    template: default
    outputs: [video16x9, video9x16, audio]
    # segment_seconds: 300  concurrency: 1
enhance: true # voice clean-up, see below
target_lufs: -16
retention: keep # keep | server (delete finished sessions after the job's retention_days)
empty_stop_minutes: 10
```

## Run it

```sh
spacebot-recorder run
```

The agent polls SpaceBot every 5 seconds while recording and every 15 seconds when idle.
Start and stop from the dashboard. When a recording stops it cleans the tracks,
transcribes, renders, and tells the dashboard which files exist (names and sizes only).
Ctrl+C stops recordings cleanly and finishes the processing first. It also stops by
itself when the channel has been empty for `empty_stop_minutes`.

If SpaceBot is unreachable the recording carries on. Reports (joined, speaker started,
stopped, job status, file list) are written to `output_dir/.queue/queue.jsonl` and sent
later, in order, even after a restart.

Other commands:

| Command                                                                                       | What it does                                                              |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `record <guild> <channel> --roster id:Name,id2:Name2 [--seconds N] [--pipeline]`              | Record by hand with no server. Only the people in `--roster` are recorded |
| `enhance <session-dir> [--no-enhance] [--target-lufs -16]`                                    | Voice clean-up on each track                                              |
| `transcribe <session-dir> [--provider none\|local\|spacebot] [--language en] [--model small]` | Words, captions, `transcript.json`, `captions.srt/.vtt/.ass`              |
| `render <session-dir> [--template name] [--encoder auto] [--outputs video16x9,audio]`         | Videos and mp3                                                            |
| `status [--json]`                                                                             | Sessions on disk and reports waiting for the server                       |
| `doctor`                                                                                      | Checks the machine                                                        |

Exit codes: 0 ok, 1 failure, 2 usage or config problem, 3 a missing program or package,
4 the server, 5 Discord. Every error names the fix.

## What gets written

```
session-<id>/
  manifest.json            session, speakers, speaking intervals, skipped people, consent
  tracks/<userId>.ogg      raw: Ogg Opus on the session timeline (kind track_raw)
  tracks/enhanced/<id>.flac  cleaned track (kind track)
  transcript.json  captions.srt  captions.vtt  captions.ass
  video-16x9.mp4  video-9x16.mp4  audio-mix.mp3
  work/                    scratch and caches (avatars, per-segment files)
```

- **Tracks.** One file per speaker. Packets are written where they arrived and gaps are
  filled with Opus silence, so every track starts at the same instant and has the same
  length. They are streamed to disk; memory stays flat for a three hour session. About
  22 MB per speaker-hour of speech.
- **Manifest.** `session_id, guild_id, channel_id, title, started_at, ended_at, duration_ms`,
  `speakers[] { user_id, name, avatar_url, track, track_enhanced, intervals: [[startMs,endMs]...], skipped }`,
  `skipped[] { user_id, reason }` and `consent { release_version_ids, cleared_user_ids, roster_fetched_at }`.
  Speaking intervals come from packet arrival times with gaps under 600 ms merged.
- **Artifact kinds** reported to the dashboard: `track` (the cleaned track; the raw one when
  clean-up is off), `track_raw`, `transcript`, `captions`, `manifest`, `video16x9`,
  `video9x16`, `audio`.

## Voice clean-up (`enhance`)

On by default, per speaker, before transcription, the waveform and the mixdown. The raw
Ogg track is never modified or deleted. Switch it off with `enhance: false` in the config,
`--no-enhance`, or the job setting `enhance: false`; change the loudness with
`target_lufs` (default -16, allowed -30 to -5). The job's settings win over the config.

The exact ffmpeg chain, run twice (the first run measures, the second applies the
measurement in linear two-pass mode):

```
aformat=channel_layouts=mono,
highpass=f=80,
afftdn=nr=11:nf=-50,
loudnorm=I=-16:TP=-1.5:LRA=11[:measured_I=..:measured_TP=..:measured_LRA=..:measured_thresh=..:offset=..:linear=true]
```

then `aresample=48000,asetnsamples=n=4096:p=0` and FLAC. The first step downmixes to mono
(Discord voice is mono already; this halves the time loudnorm needs). `afftdn` at 11 dB
is a gentle reduction so voices stay natural. A track with no speech is filtered but not
levelled. Tracks are processed side by side (up to 4 at once).

## Transcription

| Provider   | What happens                                                                                                                                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`     | no words; the video has no captions                                                                                                                                                                                                                                           |
| `local`    | runs `whisper_local.py` (faster-whisper, `word_timestamps=True`). `pip install faster-whisper`. `model: large-v3` is the most accurate and wants a GPU; `small` is fine on a CPU. Or set `command:` to any program that prints `{"words":[{"word","start","end"}],"text":""}` |
| `spacebot` | sends audio chunks to SpaceBot for speech-to-text. See Privacy                                                                                                                                                                                                                |

Each speaker has their own track, so no diarization is needed. Only the parts of a track
around speech are transcribed, in pieces of at most 10 minutes (spacebot) or 30 minutes
(local). Words from all speakers are merged into caption lines: at most 42 characters per
line, 2 lines, 6 seconds, a break at pauses over 700 ms and at speaker changes.

`transcribe.provider: auto` (the default) lets the dashboard choose between `none` and
`local` for each job and **never** `spacebot`. Only an explicit `spacebot` in your own
config sends audio anywhere.

## How the render works

ffmpeg only. Three things are drawn once, in JavaScript, into PNG files: the background
with the speaker tiles and circular avatars (downloaded once and cached; a coloured circle
with the initial when there is none), one ring image per tile, and the title and outro
cards. Names and initials are added with `drawtext`. Layouts: 1 speaker one large centred
tile, 2 side by side (stacked in 9:16), 3-4 a 2x2 grid, up to 9 a 3x3 grid. With more than
nine speakers the nine who spoke most get tiles; captions still name everyone.

Per frame ffmpeg does only what changes: a `showwaves` waveform of each speaker's cleaned
track, a **ring overlay switched on by `enable='between(t,a,b)+...'` during that speaker's
speaking intervals**, and the burned-in captions (`ass`) in the speaker's colour.

For long sessions the timeline is cut into **segments of 5 minutes** (`render.segment_seconds`).
Each segment is its own ffmpeg run, so its `enable` expressions hold only that segment's
intervals, split into chunks of at most 60 `between()` terms (one overlay per chunk), and
its caption file holds only that segment's captions. Nothing is ever held whole in memory.
Segments are joined without re-encoding, together with the title card, the outro and the
audio. A finished segment is kept (with a fingerprint of its inputs), so an interrupted
render resumes where it stopped, and `render.concurrency` renders several segments at once.

Outputs: `video-16x9.mp4` (1920x1080), `video-9x16.mp4` (1080x1920), `audio-mix.mp3`.
Templates are YAML. `templates/default.yaml` lists every setting; copy it to
`~/.config/spacebot-recorder/templates/<name>.yaml`, edit, and use `--template <name>` or
`render.template`. Your file only needs the keys you change.

Cost, measured on a 16-thread desktop CPU with an RTX 3060 that was also busy with
other work (load average 10-15), 16:9 output, 4 speakers: 120 seconds of content rendered
in 14-40 seconds, that is 3 to 8 times faster than real time. The filters (waveforms and
overlays) are the cost, not the encoder, so NVENC changes little. A three hour session
therefore takes about 25-60 minutes per video output, plus about 5-15 minutes of voice
clean-up per speaker (speakers run in parallel). The mp3 mix takes a minute or two. Use
`render.concurrency: 2` or `3` to use idle cores.

## Privacy

- **Your audio stays on your machine.** Tracks, the cleaned tracks, captions and videos are
  written to `output_dir`. The agent tells the dashboard only file names, sizes and kinds.
- **The one exception is the `spacebot` transcription provider.** If you set
  `transcribe.provider: spacebot`, chunks of each speaker's audio (at most 10 minutes
  each) are sent to your SpaceBot server for speech-to-text. The server returns the words
  and keeps nothing. With any other provider no audio leaves your machine.
  A job that asks for server transcription is ignored unless your config says `spacebot`.
- **Consent comes from the signed release roster.** The agent asks the server for the list
  of people with a valid signature right now (at the start, every 10 seconds, and whenever
  an unknown person starts talking). It only subscribes to audio from people on that list;
  anyone else is never listened to, and the dashboard is told "speaker skipped". If a person
  falls off the roster mid-session, recording of them stops and their track is deleted. If the
  roster cannot be fetched at all, nobody is recorded.
- **Tokens** are read from environment variables, never written to the config file or the
  manifest, never accepted as flags, and masked in every log line and error message.
- **Not legal advice.** Recording laws differ by country and region and may require consent
  beyond what a signature in SpaceBot records. Make sure you are allowed to record and
  publish these people's voices.

## Limits

- The first moments of someone's speech are not recorded until they are known to be on the
  roster; for people already on it there is no delay.
- If the machine sleeps or loses its network, the gap in the recording is silence.
- Discord sends no packets while a person is quiet; the silence in tracks is generated.
- Running two agents with the same bot token on one server is not supported.

## Tests

From the repository root:

```sh
bunx vitest run src/tests/recorder-agent-*.test.ts
```

The tests use a fake voice source and a fake server (`testing/`); no test needs Discord
or the network. Tests that need ffmpeg skip when it is missing.
