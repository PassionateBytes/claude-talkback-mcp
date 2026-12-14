# claude-talkback-mcp

[![npm version](https://img.shields.io/npm/v/claude-talkback-mcp.svg)](https://www.npmjs.com/package/claude-talkback-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Gives Claude Code a **voice**. It speaks short, conversational, peer-style summaries of what
it's doing out your speakers — while the full detail still scrolls in the terminal as usual.
Dual output: the screen has the transcript, the voice has the gist.

- **Installs as a Claude Code plugin** — settings in the `/plugin` dialog, keys stored as
  secrets, and `/talkback:talk on|off` to switch the voice in chat. The plain MCP-server
  install still works.
- **Talks as much as the moment needs** — three levels Claude picks per turn: `terse` (a line
  when something needs you), `narrate` (milestones while it works), `discuss` (spoken reasoning
  while planning). Fix one when you like, or replace the default with your own instructions.
- **Quiet where it can't play** — by default the voice starts only if the engine can actually
  produce sound on this machine, so one shared setup stays silent on machines without the tools.
- **Three engines, toggle live:**
  - `sapi` — your OS's built-in voice, free and offline with zero setup: Windows SAPI, macOS
    `say`, or Linux `espeak`. (macOS `say` sounds surprisingly good — no API key needed.)
  - `elevenlabs` — natural cloud voice. Bring your own API key.
  - `openai` — OpenAI's speech API, or any server that speaks the same API. Point it at a
    self-hosted Kokoro or Piper server ([setup](#natural-local-voices-kokoro-piper)) for a
    natural voice that is free and stays on your own machine.
- **A free built-in voice on every OS** — no API key required anywhere:
  - **Windows / WSL** — Windows SAPI. From WSL it reaches the Windows audio stack via
    `powershell.exe` (SAPI speaks directly; ElevenLabs MP3 plays through Windows MediaPlayer),
    so there's no audio-passthrough setup.
  - **macOS** — the built-in **`say`** command. Nothing to install, and its voices (Samantha,
    Alex, the downloadable "enhanced" ones) sound noticeably better than Windows SAPI.
  - **Linux** — `espeak` for the built-in voice (plus `ffplay` for ElevenLabs and OpenAI-compatible playback).
- **Pick any voice** — `list_voices` / `set_voice`, an env default, or a per-line override.
- **Non-blocking & interruptible** — speaking never stalls Claude; a new line can cut off the
  current one (barge-in) so it pivots to you mid-sentence.
- **Graceful fallback** — if an ElevenLabs or OpenAI-compatible call fails (quota, tier-locked
  voice, server down), it automatically falls back to SAPI so you're never left in silence.
- **Agents take turns** — multiple Claude Code windows each run their own talkback process, so
  they coordinate through a shared lockfile and never talk over each other: one voice plays at a
  time, machine-wide. Combined with per-repo voices, you always know which agent is speaking.
- **Ducks your music** (Windows/WSL) — if something is actually playing when Claude speaks
  (iTunes, Pandora, Spotify, a browser tab), it's briefly turned down so the voice is audible,
  then returned to *exactly* the level you had it at. Only apps genuinely emitting sound are
  touched, and volumes are journalled to disk first, so even a mid-sentence interruption restores
  your level rather than guessing.

## Demo

Hear the difference — click to listen/download (GitHub doesn't autoplay audio inline):

- ▶️ **Natural voice (ElevenLabs):** [`assets/demo-elevenlabs.mp3`](assets/demo-elevenlabs.mp3)
- ▶️ **Free built-in voice (Windows SAPI):** [`assets/demo-sapi.wav`](assets/demo-sapi.wav)

<sub>ElevenLabs sample generated with <a href="https://elevenlabs.io">ElevenLabs</a>.</sub>

## Tools

| Tool | What it does |
|------|--------------|
| `speak` | Speak one or two short sentences. `interrupt:true` cuts off current speech; `voice` overrides for that line. |
| `stop_speaking` | Immediately silence and clear the queue. |
| `set_talk` | Turn the voice on or off for this session. While off, `speak` says nothing. |
| `list_voices` | List every voice available for the **active engine** (★ = active). |
| `set_voice` | Set + remember the voice for this repo. Takes a name/id, a partial (`"jessica"`), a **gender** (`"female"`/`"male"` → random of that gender), or `"random"`. |
| `set_engine` | Switch between `sapi`, `elevenlabs` and `openai` at runtime. |
| `voice_status` | Report the active engine + current voice (with gender when known), and whether talk is on. |
| `list_repo_voices` | Show the central registry — which voice each repo/project has been assigned. |
| `check_setup` | Report platform, engine, talk on/off and why, whether the required audio tool + key are installed (with fixes), and whether media ducking is active. |

## Requirements

This is a **Node/TypeScript** MCP server (no Python). Beyond Node, the only dependencies are the
system audio tools — and Windows/WSL already ship them:

- **Node.js ≥ 18.**
- **Claude Code** with plugin support (`/plugin`) for the recommended install; any version with
  MCP support for the MCP-only install.
- **Windows or WSL** (primary target): nothing extra. PowerShell + the built-in Windows speech
  engine handle SAPI *and* ElevenLabs MP3 playback, and [media ducking](#ducking-your-music-windows--wsl)
  works here.
- **macOS** (experimental): the built-in `say` gives a good **free** voice out of the box — no
  ElevenLabs needed. `brew install ffmpeg` adds the `ffplay` used only for ElevenLabs playback.
  Ducking is unavailable (no per-app audio API).
- **Linux** (experimental): `sudo apt install espeak` for the free local voice, and
  `sudo apt install ffmpeg` for ElevenLabs and OpenAI-compatible playback. Ducking is unavailable.
- **ElevenLabs engine** (optional): an API key in `ELEVENLABS_API_KEY` + network access.
- **OpenAI-compatible engine** (optional): an OpenAI API key, or a reachable compatible server
  such as Kokoro-FastAPI (no key needed).

If speech doesn't play, ask Claude to run **`check_setup`** — the server reports the exact tool
that's missing and how to install it, and every `speak` result warns you when a backend is absent.

> **Platform support:** built and tested for **WSL + Windows**. The macOS/Linux paths are
> best-effort and less battle-tested; `check_setup` will tell you what's needed there.

## Install as a Claude Code plugin (recommended)

The recommended route: one install, settings in a dialog, keys stored as secrets, and a chat
command to switch the voice. The repo is also its own plugin marketplace:

```
/plugin marketplace add jarvann/claude-talkback-mcp
/plugin install talkback@claude-talkback
```

(On Claude Code 2.1.275 or later, `/plugin install talkback --marketplace jarvann/claude-talkback-mcp`
does both in one step.)

The install dialog asks for the settings: engine, voice at session start, an optional
talking-instructions file, and each engine's voice, model, URL and keys. Change them later
with `/plugin configure talkback@claude-talkback`. Keys are stored as secrets, not in your
settings file. Restart Claude Code after changing settings.

For a natural voice that stays on your machine, set up a [local speech
server](#natural-local-voices-kokoro-piper) first and enter its URL and model in the dialog.

The plugin adds a chat command:

| Command | Effect |
|---|---|
| `/talkback:talk on` | Voice on. |
| `/talkback:talk off` | Voice off; Claude stops calling `speak`. |
| `/talkback:talk status` | Engine, voice, and whether talk is on. |
| `/talkback:talk terse \| narrate \| discuss` | Fix the talking level (see [below](#how-the-conversational-behavior-works)). |
| `/talkback:talk auto` | Let Claude pick the level per turn again (the default). |
| `/talkback:talk <anything else>` | A free-form request (`slower`, `only at the end`) or a mode from your own instructions file. |

You can also just say "stop talking" or "talk to me".

The plugin runs the same server as the MCP-only install, with no build step. Don't also
register it with `claude mcp add`, or you'll get two voices.

## Install as an MCP server only

The alternative to the plugin. Register the server directly if your Claude Code has no plugin
support, if you want it in one project only (`--scope project`, shared with your team through
the project's `.mcp.json`), or if you'd rather manage updates through npm. Every feature works
except the `/talkback:talk` command: switch the voice by asking instead ("stop talking"). Settings
are the [env vars](#configuration-env-vars) below, passed with `--env`.

### 1. Install the package

```bash
npm install -g claude-talkback-mcp
```

<details>
<summary>Other ways to install</summary>

**Latest from GitHub (unreleased changes):**

```bash
npm install -g github:jarvann/claude-talkback-mcp
```

**From source (for development):**

```bash
git clone https://github.com/jarvann/claude-talkback-mcp
cd claude-talkback-mcp
npm install && npm run build
```

</details>

### 2. Register with Claude Code

`--scope user` makes it available in every project (use `--scope project` to scope to one repo).
The **same commands work on native Windows/PowerShell** — the server auto-detects the environment.

**Built-in voice (free, offline):**

```bash
claude mcp add talkback --scope user -- claude-talkback-mcp
```

**With ElevenLabs (natural voice):**

```bash
claude mcp add talkback --scope user \
  --env ELEVENLABS_API_KEY="<your-elevenlabs-key>" \
  --env TALKBACK_ENGINE="elevenlabs" \
  -- claude-talkback-mcp
```

**With a [local speech server](#natural-local-voices-kokoro-piper)** (here Kokoro):

```bash
claude mcp add talkback --scope user \
  --env TALKBACK_ENGINE="openai" \
  --env TALKBACK_OPENAI_URL="http://127.0.0.1:8880/v1" \
  --env TALKBACK_OPENAI_MODEL="kokoro" \
  -- claude-talkback-mcp
```

> **Not installed globally?** Replace `claude-talkback-mcp` with either
> `npx -y github:jarvann/claude-talkback-mcp` (no install), or — from a source checkout —
> `node /path/to/claude-talkback-mcp/dist/index.js`.

> Claude Code loads MCP servers at startup — after `mcp add` / changing env, **restart Claude
> Code** (or `/mcp` → reconnect) for changes to take effect. Confirm with `/mcp`.

## Natural local voices (Kokoro, Piper)

The `openai` engine works with any server that implements OpenAI's `POST /v1/audio/speech`.
Two self-hosted options give a natural voice that is free and never leaves your machine. Both
work with either install route: plugin users enter the values in the `/plugin` dialog, MCP-only
users pass the matching `--env` vars.

**[Kokoro](https://github.com/remsky/Kokoro-FastAPI)**: the more natural of the two.

```bash
docker run -d --name kokoro -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
```

| Plugin setting | Env var | Value |
|---|---|---|
| Speech engine | `TALKBACK_ENGINE` | `openai` |
| Speech API base URL | `TALKBACK_OPENAI_URL` | `http://127.0.0.1:8880/v1` |
| Speech model | `TALKBACK_OPENAI_MODEL` | `kokoro` |
| Voice (optional) | `TALKBACK_OPENAI_VOICE` | e.g. `af_heart`; empty = auto-pick per repo |

`list_voices` then shows Kokoro's voices with their gender (`af_heart`, `bm_george`, ...), and
each repo auto-picks one like it does on the other engines. Use the `-gpu` image if you have an
NVIDIA GPU.

**[Piper](https://github.com/OHF-Voice/piper1-gpl)**, via [Speaches](https://github.com/speaches-ai/speaches):
for weaker machines. Kokoro needs a reasonably fast CPU: on a weak or shared one it can generate
speech slower than it plays, and lines fall further and further behind. Piper is far lighter and
runs faster than real time almost anywhere, at some cost in naturalness.

```bash
docker run -d --name speaches -p 127.0.0.1:8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu
curl -X POST http://127.0.0.1:8000/v1/models/speaches-ai/piper-en_US-lessac-medium   # download a voice
```

| Plugin setting | Env var | Value |
|---|---|---|
| Speech engine | `TALKBACK_ENGINE` | `openai` |
| Speech API base URL | `TALKBACK_OPENAI_URL` | `http://127.0.0.1:8000/v1` |
| Speech model | `TALKBACK_OPENAI_MODEL` | `speaches-ai/piper-en_US-lessac-medium` |

Each Piper model is a single voice, so with Piper you pick the voice through the model and
`set_voice` has no audible effect. Prefer `-medium` models: the `-high` ones are several times
slower.

The server doesn't have to run where Claude Code does: any URL it can reach works, for example a
faster laptop's Kokoro reached from a remote dev box through an SSH port forward.

## Configuration (env vars)

Plugin users set these through the `/plugin` dialog: each dialog field maps to one variable
below. Variables without a dialog field (ducking, the audio lock, ElevenLabs fine-tuning) keep
their defaults unless set in the environment Claude Code is started from, which both install
routes pass on to the server.

**General**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_ENGINE` | `elevenlabs` if a key is set, else `sapi` | Which engine to start on. |
| `TALKBACK_STARTUP` | `auto` | Voice at session start: `on`, `off`, or `auto` = on only if the active engine can play on this machine (audio tool installed, plus key set or server reachable). With `auto`, one shared configuration stays quiet on machines without the tools. |
| `TALKBACK_INSTRUCTIONS_FILE` | — | Markdown file that replaces the built-in guidance on when and how to talk (see [below](#how-the-conversational-behavior-works)). |
| `TALKBACK_MAX_CHARS` | `600` | Hard cap on spoken length — safety net so nothing long is read aloud. |
| `TALKBACK_NO_AUDIO_LOCK` | (off) | Set to `1` to disable cross-agent coordination and let windows play audio at the same time. |
| `TALKBACK_STATE_DIR` | `~/.claude-talkback` | Where per-repo voice choices, the audio lock, and ducking journals are stored. |
| `TALKBACK_NO_DUCKING` | (off) | Set to `1` to leave other apps' volume alone while speaking. |
| `TALKBACK_DUCK_LEVEL` | `0.15` | How far playing apps are turned down, as a fraction of their current volume (`0`–`1`). `0.15` = 15% of wherever you had it. |

**SAPI**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_VOICE` | system default | SAPI voice name (e.g. `Microsoft Zira Desktop`). |
| `TALKBACK_RATE` | `1` | Speech speed, SAPI scale `-10`..`10`. |

**ElevenLabs**

| Var | Default | Meaning |
|-----|---------|---------|
| `ELEVENLABS_API_KEY` | — | Your key (required for the `elevenlabs` engine). |
| `ELEVENLABS_VOICE_ID` | Jessica (`cgSgspJ2msm6clMCkdW9`) | Default voice id. |
| `ELEVENLABS_MODEL` | `eleven_flash_v2_5` | TTS model. Flash = fastest (~75ms) and half-price; use `eleven_multilingual_v2` or `eleven_v3` for richer, more expressive quality (slower, full price). |
| `ELEVENLABS_FORMAT` | `mp3_44100_128` | Output format (PCM needs a paid tier). |
| `ELEVENLABS_SPEED` | `0.9` | Pacing, `0.7`–`1.2`. `<1` = slower/less rushed. |
| `ELEVENLABS_STABILITY` | `0.5` | `0`–`1`. Higher = more consistent delivery. |
| `ELEVENLABS_SIMILARITY` | `0.75` | `0`–`1`. Similarity boost. |

**OpenAI-compatible**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_OPENAI_URL` | `https://api.openai.com/v1` | Base URL of the speech API. Set it to a self-hosted server, e.g. `http://127.0.0.1:8880/v1` for Kokoro-FastAPI. |
| `TALKBACK_OPENAI_API_KEY` | — | Key sent as a bearer token. Leave unset for servers that need none. |
| `OPENAI_API_KEY` | — | Used only when `TALKBACK_OPENAI_URL` is OpenAI itself, so a custom server never receives it. |
| `TALKBACK_OPENAI_MODEL` | `tts-1` | Model name. `kokoro` for Kokoro-FastAPI; `gpt-4o-mini-tts` or `tts-1-hd` on OpenAI. |
| `TALKBACK_OPENAI_VOICE` | auto-picked per repo | Pin a voice (`af_heart` on Kokoro, `nova` on OpenAI). |
| `TALKBACK_OPENAI_SPEED` | `1` | Speech speed, `0.25`–`4`. |

### A note on free-tier ElevenLabs

On a **free** ElevenLabs plan, only the ~21 **premade** voices work through the API. "Professional"
/ Voice-Library voices you've added (e.g. **Ava**) return `402 paid_plan_required` via the API even
though they work in the ElevenLabs app — using them here needs a paid plan (Starter and up). When
that happens the server logs it and falls back to SAPI for that line. Once you upgrade,
`set_voice ava` works with no code changes.

## Per-repo voices (a different voice per project)

Every repo automatically gets its **own** voice, so when you have multiple Claude Code windows
open you can tell them apart by ear — like different teammates.

- **Auto-assigned on first load.** The first time the server starts in a repo, it picks a voice at
  random and remembers it — preferring one **no other repo is already using**, so projects stay
  distinct until you run out of voices.
- **Persistent.** Choices are saved to `~/.claude-talkback/repos.json`, keyed by repo path, so a
  repo keeps its voice across restarts. (Override the location with `TALKBACK_STATE_DIR`.)
- **Change it anytime.** Ask Claude to switch — `set_voice` takes a name (`"brian"`), a gender
  (`"female"` / `"male"` → a random voice of that gender), or `"random"`, and saves the new pick
  for that repo. `voice_status` says which voice/gender is active right now.
- **See the whole map.** `list_repo_voices` prints the central registry (the `→` marks the current
  repo):

  ```
  Voices by repo:
    /work/repoA  —  Callum - Husky Trickster, male [elevenlabs]
  → /work/repoB  —  Alice - Clear, Engaging Educator, female [elevenlabs]
    /work/repoC  —  Liam - Energetic, Social Media Creator, male [elevenlabs]
  ```

Auto-pick only draws from **free-tier premade** ElevenLabs voices, so it never lands on a
tier-locked one. To pin a repo to a specific voice, set `ELEVENLABS_VOICE_ID` in that repo's
registration — an explicit pin always wins and is never overwritten.

## Ducking your music (Windows / WSL)

When Claude speaks, anything already playing is briefly turned down so the voice isn't buried,
then put back. This is **per-application** — it moves the app's slider in the Windows Volume
Mixer, not your master volume and not the app's own internal volume.

- **Only apps actually making noise are touched.** Talkback checks each audio session's live peak
  meter, so an app that merely has the audio device open (a silent browser tab, an idle Zoom) is
  left alone. Sampling runs over a short window because a single reading often lands between
  waveform peaks and reads as silence.
- **Your level is preserved exactly.** Ducking is proportional — if you had Spotify at 55%, it
  drops to 15% *of that* and returns to 55%, not to 100%.
- **Interruptions are safe.** Barge-in kills the speaking process outright, which would otherwise
  strand your music quiet forever. Volumes are journalled to
  `~/.claude-talkback/ducked-<pid>.json` *before* anything changes, so an interrupted line — or a
  talkback crash, recovered on next startup — still restores your exact levels. The journal is
  per-process, and an instance only reclaims journals whose owner has exited, so several Claude
  Code windows never trip over each other's recovery data.
- **It isn't just media players.** Detection is behavioural, not a list of known apps, so anything
  using normal Windows audio works — media players, browser tabs (the session belongs to a
  renderer child process, which is handled), and games. Tested against a game running borderless
  windowed at barely-audible ambient volume.

Set `TALKBACK_DUCK_LEVEL` to change how far things drop, or `TALKBACK_NO_DUCKING=1` to turn it
off. `check_setup` reports whether ducking is active. The default `0.15` is tuned for music; for
gaming, something gentler like `0.4` keeps combat and dialogue audible under the voice.

> **Windows/WSL only.** macOS has no public API for ducking another app's audio — the workable
> options there are lowering *system* volume (which would quiet Claude's own voice too) or an
> AppleScript allowlist that only covers a couple of apps and misses browser audio entirely.
> Rather than ship something that half-works, macOS and Linux simply speak over the music, exactly
> as before.

> **One exception:** an app holding the audio device in **exclusive mode** bypasses the Windows
> mixer entirely, so nothing outside it can adjust its volume — ducking silently does nothing
> there. This is rare in practice: exclusive mode is mostly used by pro audio software (ASIO) and
> by games in true fullscreen-exclusive, which most modern titles no longer default to. Borderless
> windowed — the common case — shares the mixer and ducks normally.

## How the conversational behavior works

The server ships **instructions** (surfaced to Claude Code on connect) that set how and when
Claude talks. The default is [`instructions/default.md`](instructions/default.md): three
levels that Claude picks per turn, so it talks as much as the situation calls for.

| Mode | When | What you hear |
|---|---|---|
| `terse` | quick answers, finished results | one short line at the end, only when something needs you |
| `narrate` | multi-step work | a line when real work starts, one per milestone, the gist at the end |
| `discuss` | planning, design questions | the reasoning in full sentences, a few at a time, while the written answer builds up |

Fix a level with `/talkback:talk terse` (or `narrate`, `discuss`), or just ask ("keep it
short", "talk me through it"). `/talkback:talk auto` hands the choice back to Claude. Beyond the
modes, the default asks Claude to give a heads-up before slow work and run it in the
background, to keep turns short so you can interrupt, and to write for the ear: no code,
paths or tables read aloud, just what they mean.

### Your own talking style

Set `TALKBACK_INSTRUCTIONS_FILE` (plugin setting: *Talking instructions file*) to a markdown
file and its text replaces the default entirely. The server still adds the tool reference
and the on/off state, so only write how and when to talk. The easiest start is a copy of
[`instructions/default.md`](instructions/default.md) to edit: other modes, a different tone,
a fixed language. Point the setting at your copy, not at the installed plugin's file, which
is replaced on every update.

Raise `TALKBACK_MAX_CHARS` if your style asks for longer spoken passages.

> **Note on "talk to it while it works":** Claude Code is turn-based — while it's blocked on a
> single foreground operation it isn't running, so there's no true simultaneous chat *within*
> one call. The conversational feel comes from Claude **backgrounding** slow work so turns stay
> short and control returns to you frequently. That behavior lives in the instructions above.

## License

[MIT](LICENSE) © Cory Loriot
