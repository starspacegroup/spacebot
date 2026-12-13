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
| Python 3 and `pip install faster-whisper` (GPU: see Transcription)     | only for `local` transcription                                                                                 |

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
    model: auto # local only: auto, large-v3, small, medium ... (auto: large-v3 on an NVIDIA GPU, else small)
    # cpu_model: small # what auto uses without a GPU; medium is a little better and about 3x slower
    # vocabulary: [NebulaKit, Starfall] # names and terms to spell right (see Transcription)
    # source: auto # auto | enhanced | raw: which audio is transcribed
    # command: python3 "{script}" --audio "{audio}" --model "{model}" --language "{language}"
render:
    encoder: auto # auto | libx264 | h264_nvenc
    template: default
    outputs: [video16x9, video9x16, audio]
    # segment_seconds: 300  concurrency: 1
enhance: true # voice clean-up, see below
polish: false # true adds EQ, de-esser and compression on top of the clean-up (off by default)
target_lufs: -14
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

| Command                                                                                                                            | What it does                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `record <guild> <channel> --roster id:Name,id2:Name2 [--seconds N] [--pipeline]`                                                   | Record by hand with no server. Only the people in `--roster` are recorded |
| `enhance <session-dir> [--no-enhance] [--no-polish] [--target-lufs -16]`                                                           | Voice clean-up and polish on each track                                   |
| `transcribe <session-dir> [--provider none\|local\|spacebot] [--language en] [--model auto] [--vocabulary "A, B"] [--source auto]` | Words, captions, `transcript.json`, `captions.srt/.vtt/.ass`              |
| `render <session-dir> [--template name] [--brand dir\|file \| --no-brand] [--encoder auto] [--outputs video16x9,audio]`            | Videos and mp3 (see Branding)                                             |
| `status [--json]`                                                                                                                  | Sessions on disk and reports waiting for the server                       |
| `doctor`                                                                                                                           | Checks the machine                                                        |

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

## Voice clean-up and polish (`enhance`)

On by default, per speaker, before transcription, the waveform and the mixdown. The raw
Ogg track is never modified or deleted. Switch it all off with `enhance: false` in the config,
`--no-enhance`, or the job setting `enhance: false`. Polish (vocal EQ, de-esser, compression) is OFF by
default; turn it on with `polish: true`, `--polish` on `enhance`, or the job setting. Change
the loudness with `target_lufs` (default -14, allowed -30 to -5). The job's settings win over the config. Changing `polish`
or `target_lufs` makes `enhance` redo the finished tracks.

The clean-up chain (the default, `polish: false`), run twice (the first run measures, the second
applies the measurement in linear two-pass mode). `tn=1` keeps tracking the noise while the
person talks; the limiter shaves speech peaks (typically 15 to 20 dB above the loudness) so -14
LUFS is reachable under the -1.5 dBTP ceiling (measured: without it the sample clip tops out
near -16):

```
aformat=channel_layouts=mono,
highpass=f=80,
afftdn=nr=20:nf=-45:tn=1,
alimiter=limit=0.3:level=0:attack=5:release=60,
loudnorm=I=-14:TP=-1.5:LRA=11[:measured_I=..:measured_TP=..:measured_LRA=..:measured_thresh=..:offset=..:linear=true]
```

The polish chain (opt-in) adds these between the noise reduction and the loudness step,
and runs three times (a quick level measurement first; then measure; then apply):

```
aformat=channel_layouts=mono,
highpass=f=80,
afftdn=nr=11:nf=-50,
equalizer=f=250:t=q:w=0.7:g=-2,                      # less mud
equalizer=f=3500:t=q:w=0.9:g=2.5,                    # presence
volume=<stage_gain_db>dB,                            # per track: brings it to the target loudness
acrossover=split=6500:order=4th[ds_lo][ds_hi];       # split-band de-esser
[ds_hi]acompressor=threshold=-34dB:ratio=3:attack=2:release=40:knee=2:makeup=1[ds_hc];
[ds_lo][ds_hc]amix=inputs=2:normalize=0:duration=longest,
agate=threshold=-30dB:ratio=2.5:range=-12dB:attack=10:release=300:knee=6,   # soft downward expander
acompressor=threshold=-16dB:ratio=2.2:attack=15:release=150:knee=3:makeup=2dB,
loudnorm=I=-16:TP=-1.5:LRA=11[:measured_...:linear=true],
aresample=48000,
alimiter=limit=0.83:level=0:attack=5:release=50
```

Both end in `asetnsamples=n=4096:p=0` and FLAC (the clean-up chain is also followed by
`aresample=48000`; the polish chain has it inside). The code exports both (`CLEANUP_CHAIN`, `POLISH_CHAIN` in
`lib/enhance.mjs`) and the manifest's `enhance.chain` holds the one that ran, with the stage
gain per speaker in `enhance.stage_gain_db`. Why each stage:

- **Mono first.** Discord voice is mono already; this halves the time loudnorm needs.
- **Noise reduction.** `afftdn` at 11 dB is a gentle reduction so voices stay natural.
- **EQ.** A wide -2 dB cut at 250 Hz takes out proximity mud; +2.5 dB at 3.5 kHz adds presence
  (the measured Discord voice is dull there). There is no "air" shelf on purpose: Discord's
  Opus voice carries almost nothing above 8 kHz (17 dB below the 5-8 kHz band in the real clip,
  nothing above 12 kHz), and boosting an empty band only raises codec noise.
- **Stage gain.** Compressors and expanders act at fixed levels, and microphones differ by
  10 dB or more. So the track is first raised or lowered to the target loudness (one `volume`
  step, measured by a quick high-pass + EQ + EBU R128 pass, limited to -24 to +30 dB); the
  thresholds below then sit at fixed distances from the speech level on every track.
- **De-esser.** ffmpeg's own `deesser` did nothing at mild settings and added energy above
  20 kHz at strong ones, so this one splits at 6.5 kHz (4th-order Linkwitz-Riley) and
  compresses only the top band, fast. It leaves normal speech alone (under 0.2 dB change on
  the real clip) and takes 3-5 dB off 5-12 kHz hiss bursts.
- **Expander and compressor.** The compressor evens out loud and soft phrases (2.2:1 above
  -16 dB, soft knee, 15 ms attack, 150 ms release, +2 dB make-up; 5-7 dB of reduction on the
  loudest words, about 1 dB on average). Any compressor followed by a level step lifts what is
  below its threshold, breaths and room noise included, so a mild downward expander (at most
  12 dB deep, 2.5:1, soft knee) runs ahead of it.
- **loudnorm and limiter.** loudnorm hits the target with a true peak under -1.5 dBTP. It
  works in linear mode when the track's loudness range is within LRA 11 and the peaks allow
  it; otherwise it falls back to its own dynamic mode, which on speech with long silences
  (most Discord sessions) is the usual case, with or without the polish. The sample-peak
  limiter at 0.83 (-1.6 dBFS) after the resample is a safety for the few inter-sample peaks.

A track with no speech is filtered but not levelled or polished. Tracks are processed side by
side (up to 4 at once). The polish chain takes about 1.8 times as long as the clean-up chain
(measured on the machine below).

Measured on the real 61 s Discord recording of one speaker (raw Opus track, 50 % digital
silence between phrases), clean-up only against polish:

|                                                                        | raw        | clean-up | polish |
| ---------------------------------------------------------------------- | ---------- | -------- | ------ |
| Integrated loudness (target -16 LUFS)                                  | -20.7      | -16.7    | -16.1  |
| True peak (limit -1.5 dBTP)                                            | -0.5       | -1.5     | -1.6   |
| Samples at full scale                                                  | 0          | 0        | 0      |
| Spread of speech levels, 10th to 95th percentile of 100 ms frames (dB) | 19.6       | 14.2     | 12.0   |
| Digital-silence frames kept exactly silent                             | 301 of 301 | 287      | 287    |
| Quietest non-silent frames vs speech (dB)                              | -54.5      | -58.1    | -59.3  |
| Breath/click frames lifted vs clean-up (dB)                            |            | 0        | +2.1   |
| EBU LRA (LU)                                                           | 18.1       | 10.9     | 20.4   |

The EBU LRA number is not meaningful on this clip: half of it is silence, so a handful of
3-second windows holding only a breath sit a few dB either side of LRA's relative gate, and
polish lifts those breaths by about 2 dB against the speech. The speech-level spread above is
the number to read. The equalizer alone moved 200-315 Hz by -2.0 dB and 3.15-5 kHz by +3.4 dB
against the clean-up, and nothing above 8 kHz by more than +0.4 dB (same gain, same frames).

## Transcription

| Provider   | What happens                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `none`     | no words; the video has no captions                                                                                                              |
| `local`    | runs `whisper_local.py` (faster-whisper): see below. Or set `command:` to any program that prints `{"words":[{"word","start","end"}],"text":""}` |
| `spacebot` | sends audio chunks to SpaceBot for speech-to-text. See Privacy                                                                                   |

Each speaker has their own track, so no diarization is needed. Only the parts of a track
around speech are transcribed, in pieces of at most 10 minutes (spacebot) or 30 minutes
(local). Words from all speakers are merged into caption lines: at most 42 characters per
line, 2 lines, 6 seconds, a break at pauses over 700 ms and at speaker changes.

### Local transcription

```sh
pip install faster-whisper                              # CPU works with just this
pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*" # NVIDIA GPU: the CUDA 12 libraries
```

Use the Python that has them: `SPACEBOT_RECORDER_PYTHON=/path/to/venv/bin/python`. The script
finds the pip CUDA libraries by itself, so `LD_LIBRARY_PATH` needs no change. A current NVIDIA
driver (CUDA 12 capable, 525 or newer) is the only system part; no CUDA toolkit is needed.

`model: auto` (the default) uses `large-v3` in float16 on a working NVIDIA GPU (about 4 GB of
video memory) and `cpu_model` (default `small`, int8) otherwise. The script says which it chose
on stderr, and the agent logs it. If the GPU fails when the model loads or on the first chunk
(a missing cuBLAS only shows then), it continues on the CPU with `cpu_model`. Name a model
(`model: medium`) to use that one on both.

The model is loaded once per run: the agent starts the script once with `--serve` and sends it
every chunk of every speaker. A custom `command:` is still run once per chunk, with `{audio}`
`{language}` `{model}` `{script}` filled in.

Decoding is tuned for speech chats: beam size 5, no carry-over between sentences (that stops
repeat loops), voice-activity filtering, a temperature fallback, and checks that drop a segment
that looks like noise (no-speech probability, compression ratio, a long silence inside a
segment). A track of pure noise produced no words in every test.

**Vocabulary.** The engine is given a short prompt (`Glossary: ...`) with the speakers' names,
the session title and `transcribe.vocabulary` (a list, or one comma-separated string;
`--vocabulary "NebulaKit, Zephyra Okonkwo"` on `transcribe`; `vocabulary: false` turns the
prompt off). Put the names and jargon of your community there: it is what fixes spellings.

**Which audio.** `source: auto` transcribes the raw track with its loudness evened out (gain
only, no EQ or compression), so it does not change when the clean-up chain does. `enhanced`
uses the cleaned track; `raw` is the same as `auto`. A quiet speaker's phrases are lost
without the loudness step, so the raw track is never transcribed unlevelled.

Pieces are cut at silences. Only a mic that never goes quiet for 30 minutes is cut mid-speech;
those pieces overlap by 4 s and each word is kept once, from the piece that owns its midpoint.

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

## Branding

A server owner designs the look of the videos on the SpaceBot dashboard (Releases, Brand): a
name, colours, a font, a logo and a background picture, plus layers (pictures, text and
boxes) on the intro card, over the speaker tiles, and on the outro card. The format is in
`docs/release-brand-spec.md`. The agent draws it; you do nothing.

**What `render` fetches.** When it has a server connection (an agent token in the
environment) and the session has an id, `render` asks SpaceBot once for the brand of that
session's server and downloads each picture the brand uses (PNG, JPEG or WebP, at most 1 MB
each; the bytes are checked, not only the name). Everything is stored in the session folder
and the videos are drawn from those files:

```
session-<id>/brand/brand.json          the brand, as the server sent it (normalised)
session-<id>/brand/assets/<id>.png     one file per picture used
```

**Offline.** With no connection (no token, or the server cannot be reached) `render` uses
`session-<id>/brand/` if it is there, so a session fetched once can be re-rendered on a plane.
With no saved copy either, it renders the default look. A failed download is a warning, never
a failed render; a picture that cannot be downloaded is skipped (its layer draws nothing), and
a copy saved earlier is kept. `render` prints one line saying which it used, for example
`Brand: downloaded from the server, saved in .../brand.`

**Try a look yourself.**
`render <session-dir> --brand <folder-or-brand.json>` renders from a local brand (a `brand.json`
or `brand.yaml` plus an `assets/` folder next to it, picture `assets/logo.png` is asset id
`logo`) and does not ask the server. To get a starting point:

```sh
node scripts/recorder-agent/testing/make-brand-sample.mjs ./my-brand
spacebot-recorder render session-<id> --brand ./my-brand
```

`render --no-brand` ignores the server and any saved copy and renders the default look.

**Precedence**, lowest first: the built-in defaults, then the brand, then the keys your own
template file sets explicitly. The brand fills in colours (`background`, `panel`, `text`), the
speaker `palette` (when it lists any colours), the font, and the intro and outro lengths
(`title.seconds`, `outro.seconds`). The accent colour tints the outline of the speaker tiles
and the ring around each avatar. So if your template says `background: '#101010'`, the
background stays `#101010` and the brand still supplies the rest. A template file copied whole
from `default.yaml` sets nothing that differs from the default, so it does not hide the brand.

**Fonts.** `sans`, `serif`, `mono`, `rounded` and `condensed` are looked up through
fontconfig (`serif` is Liberation Serif, `mono` Liberation Mono, `condensed` Roboto Condensed
or Liberation Sans Narrow, `rounded` Nunito or Varela Round, each with a few alternatives). A
family that is not installed is not an error: the template's font is used and a warning says so.
Variable font files are used at their default weight (bold text is not synthesised).

**Layers.** Positions are percents of the picture; a layer can carry a separate rectangle for
9:16. Order, back to front: background colour, background picture (filled, then darkened),
speaker tiles, avatars, names, the brand's `main` layers, speaking rings and waveforms,
caption bubbles. Intro and outro cards show their own layers over the background. An intro
or outro that still has the default layers is drawn exactly as before from the template's
`title` and `outro` text (with the speaker dots), so a server that never set a brand looks
the same as it always did. A scene with an empty `layers` list also falls back to that.

**Text layers.** `size` is a percent of the picture height. Text is wrapped to the layer's
width using the real glyph widths of the font file (read from the font's own tables;
kerning is ignored, so lines are at most as wide as measured), centred vertically, and
aligned left, centre or right. Lines that do not fit the layer's height are dropped and the
last one ends in `...`. The text is drawn through a mask the size of the layer, so it cannot
spill outside the rectangle (a single line taller than the rectangle is cut at its edges). Owner text
never goes into the ffmpeg command line or filter graph: it is written to a file for each line
and drawn with expansion off, so quotes, `%`, `:`, backslashes and braces are plain characters.
Emoji need a font that has them (the video fonts do not, so they show as an empty box).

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
