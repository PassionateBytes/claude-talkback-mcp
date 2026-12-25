# claude-talkback-mcp

[![npm version](https://img.shields.io/npm/v/claude-talkback-mcp.svg)](https://www.npmjs.com/package/claude-talkback-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Gives Claude Code a **voice**. It speaks short, conversational, peer-style summaries of what
it's doing out your speakers — while the full detail still scrolls in the terminal as usual.
Dual output: the screen has the transcript, the voice has the gist.

- **Four engines, switch live:**
  - `sapi` — your OS's built-in voice, free and offline with zero setup: Windows SAPI, macOS
    `say`, or Linux `espeak`. (macOS `say` sounds surprisingly good — no API key needed.)
  - `elevenlabs` — natural cloud voice. Bring your own API key.
  - `voicebox` — natural **local** voice, free and unlimited: plugs into the open-source
    [VoiceBox](https://github.com/jamiepine/voicebox) app (Qwen3-TTS, Kokoro, Chatterbox, voice
    cloning) running on your machine. No API key, no quota — just have the app open.
  - `openai` — any self-hosted server with an OpenAI-compatible speech API, such as
    [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI): a natural voice that is free and
    stays on your own machine.
- **A free built-in voice on every OS** — no API key required anywhere:
  - **Windows / WSL** — Windows SAPI. From WSL it reaches the Windows audio stack via
    `powershell.exe` (SAPI speaks directly; ElevenLabs MP3 plays through Windows MediaPlayer),
    so there's no audio-passthrough setup.
  - **macOS** — the built-in **`say`** command. Nothing to install, and its voices (Samantha,
    Alex, the downloadable "enhanced" ones) sound noticeably better than Windows SAPI.
  - **Linux** — `espeak` for the built-in voice (plus `ffplay` for the other engines).
- **Pick any voice** — `list_voices` / `set_voice`, an env default, or a per-line override.
- **Non-blocking & interruptible** — speaking never stalls Claude; a new line can cut off the
  current one (barge-in) so it pivots to you mid-sentence.
- **Graceful fallback** — if an ElevenLabs call fails (quota, tier-locked voice, network) or the
  VoiceBox app or your speech server isn't running, it automatically falls back to SAPI so you're
  never left in silence.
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
| `list_voices` | List every voice available for the **active engine** (★ = active). |
| `set_voice` | Set + remember the voice for this repo. Takes a name/id, a partial (`"jessica"`), a **gender** (`"female"`/`"male"` → random of that gender), or `"random"`. |
| `set_engine` | Switch between `sapi`, `elevenlabs`, `voicebox`, and `openai` at runtime. |
| `voice_status` | Report the active engine + current voice, including whether it's male or female. |
| `list_repo_voices` | Show the central registry — which voice each repo/project has been assigned. |
| `check_setup` | Report platform, engine, whether the required audio tool + key are installed (with fixes), and whether media ducking is active. |

## Requirements

This is a **Node/TypeScript** MCP server (no Python). Beyond Node, the only dependencies are the
system audio tools — and Windows/WSL already ship them:

- **Node.js ≥ 18.**
- **Windows or WSL** (primary target): nothing extra. PowerShell + the built-in Windows speech
  engine handle SAPI *and* ElevenLabs MP3 playback, and [media ducking](#ducking-your-music-windows--wsl)
  works here.
- **macOS** (experimental): the built-in `say` gives a good **free** voice out of the box — no
  ElevenLabs needed. `brew install ffmpeg` adds the `ffplay` used only for ElevenLabs playback.
  Ducking is unavailable (no per-app audio API).
- **Linux** (experimental): `sudo apt install espeak` for the free local voice, and
  `sudo apt install ffmpeg` for ElevenLabs playback. Ducking is unavailable.
- **ElevenLabs engine** (optional): an API key in `ELEVENLABS_API_KEY` + network access, and
  `TALKBACK_ENGINE=elevenlabs` to select it — the key alone won't switch engines.
- **VoiceBox engine** (optional): the free [VoiceBox](https://github.com/jamiepine/voicebox)
  desktop app installed and running (it hosts a local API on port `17493`), with at least one
  voice profile created in the app. On macOS/Linux, MP3/WAV playback uses the same `ffplay` as
  ElevenLabs; on Windows/WSL nothing extra is needed.
- **OpenAI-compatible engine** (optional): a reachable self-hosted server such as Kokoro-FastAPI
  (no key needed). Playback works as for ElevenLabs.

If speech doesn't play, ask Claude to run **`check_setup`** — the server reports the exact tool
that's missing and how to install it, and every `speak` result warns you when a backend is absent.

> **Platform support:** built and tested for **WSL + Windows**. The macOS/Linux paths are
> best-effort and less battle-tested; `check_setup` will tell you what's needed there.

## Install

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

## Register with Claude Code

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

**With VoiceBox (natural voice, free & local):**

```bash
claude mcp add talkback --scope user \
  --env TALKBACK_ENGINE="voicebox" \
  -- claude-talkback-mcp
```

Install [VoiceBox](https://voicebox.sh), create a voice profile in the app, and keep the app
running — talkback auto-picks a profile per repo just like the other engines. Confirm a test
generation works **inside the VoiceBox app** before wiring it up here.

**Which model — this matters more than anything else here.** VoiceBox can generate with several
models, and they are not close on speed. Measured on an RTX 3090, generating the same three lines:

| Model | Short line | Long line | vs. realtime |
|-------|-----------|-----------|--------------|
| **LuxTTS** | **0.8s** | **0.8s** | ~10× faster |
| Qwen3-TTS 0.6B | 10.0s | 43.4s | ~3.5× slower |
| Qwen3-TTS 1.7B | 12.6s | 40.8s | ~5× slower |

Qwen is the app's default and is *slower than the speech it produces*, so during a long task the
voice falls further behind with every line. LuxTTS returns in under a second no matter the length,
and still clones a voice profile. **Talkback therefore requests LuxTTS by default** — set
`TALKBACK_VOICEBOX_ENGINE` to override, or to `""` to use whatever the profile specifies.

> **Known VoiceBox issues:** the **TADA (HumeAI)** engine fails for everyone with
> *"HumeAI/tada-codec does not appear to have a file named pytorch_model.bin…"*
> ([voicebox#734](https://github.com/jamiepine/voicebox/issues/734)), and **Chatterbox Turbo**
> fails with *"Unexpected result type: &lt;class 'float'&gt;"* — both reproduce inside the VoiceBox
> app itself, so they aren't talkback bugs. LuxTTS and Qwen3-TTS both work.

**WSL users — read this.** VoiceBox runs on the Windows side and binds its API to
`127.0.0.1:17493`, which WSL's default **NAT** networking cannot reach — talkback will fall back
to the local voice and `check_setup` will report the app unreachable. Two fixes:

- **Mirrored networking (recommended, Windows 11 22H2+):** add `networkingMode=mirrored` under
  the `[wsl2]` section of `C:\Users\<you>\.wslconfig`, then run `wsl --shutdown` from Windows and
  reopen your terminals (this restarts every WSL session). After that, `localhost:17493` works
  from WSL with no extra talkback config.
- **Port proxy (no WSL restart):** in an **admin** PowerShell, forward the WSL gateway address to
  loopback and allow it through the firewall, then point talkback at the gateway IP (find it with
  `ip route show default` in WSL):

  ```powershell
  netsh interface portproxy add v4tov4 listenaddress=<gateway-ip> listenport=17493 connectaddress=127.0.0.1 connectport=17493
  netsh advfirewall firewall add rule name="VoiceBox WSL" dir=in action=allow protocol=TCP localport=17493
  ```

  and register with `--env TALKBACK_VOICEBOX_URL="http://<gateway-ip>:17493"`.

**With a local Kokoro voice (natural, free, nothing leaves your machine):**

```bash
docker run -d --name kokoro -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest

claude mcp add talkback --scope user \
  --env TALKBACK_ENGINE="openai" \
  --env TALKBACK_OPENAI_URL="http://127.0.0.1:8880/v1" \
  --env TALKBACK_OPENAI_MODEL="kokoro" \
  -- claude-talkback-mcp
```

`list_voices` then shows Kokoro's voices with their gender (`af_heart`, `bm_george`, ...), and
each repo auto-picks one like it does on the other engines. Use the `-gpu` image if you have an
NVIDIA GPU. Any other server that implements `POST /v1/audio/speech` works the same way.

Kokoro needs a reasonably fast CPU: on a weak or shared one it can generate speech slower than it
plays, and lines fall further and further behind. [Piper](https://github.com/OHF-Voice/piper1-gpl)
is far lighter and runs faster than real time almost anywhere, at some cost in naturalness.
[Speaches](https://github.com/speaches-ai/speaches) serves it through the same API:

```bash
docker run -d --name speaches -p 127.0.0.1:8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu
curl -X POST http://127.0.0.1:8000/v1/models/speaches-ai/piper-en_US-lessac-medium   # download a voice

claude mcp add talkback --scope user \
  --env TALKBACK_ENGINE="openai" \
  --env TALKBACK_OPENAI_URL="http://127.0.0.1:8000/v1" \
  --env TALKBACK_OPENAI_MODEL="speaches-ai/piper-en_US-lessac-medium" \
  -- claude-talkback-mcp
```

Each Piper model is a single voice, so with Piper you pick the voice through
`TALKBACK_OPENAI_MODEL` and `set_voice` has no audible effect. Prefer `-medium` models: the
`-high` ones are several times slower.

> **Not installed globally?** Replace `claude-talkback-mcp` with either
> `npx -y github:jarvann/claude-talkback-mcp` (no install), or — from a source checkout —
> `node /path/to/claude-talkback-mcp/dist/index.js`.

> Claude Code loads MCP servers at startup — after `mcp add` / changing env, **restart Claude
> Code** (or `/mcp` → reconnect) for changes to take effect. Confirm with `/mcp`.

## Configuration (env vars)

**General**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_ENGINE` | `sapi` | Which engine to start on: `sapi`, `elevenlabs`, `voicebox`, or `openai`. The built-in voice is always the default — the others are opt-in, and setting an API key alone does **not** switch engines. |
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

**VoiceBox**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_VOICEBOX_URL` | `http://127.0.0.1:17493` | Where the VoiceBox app's local API lives. Point it at the Windows host IP when talkback runs in WSL without mirrored networking. |
| `TALKBACK_VOICEBOX_PROFILE` | auto-picked per repo | Pin a specific voice-profile id. An explicit pin always wins and is never overwritten. |
| `TALKBACK_VOICEBOX_ENGINE` | `luxtts` | Which model generates the audio. LuxTTS is ~50× faster than the app's Qwen default and still clones. Set to `""` to use the profile's own setting. |
| `TALKBACK_VOICEBOX_TIMEOUT_MS` | `180000` | Longest to wait for one line, `5000`–`900000`. The first line after the app starts also loads the model, which can be slow. |
| `TALKBACK_VOICEBOX_POLL_MS` | `400` | How often to check whether the clip is ready, `100`–`5000`. |

**OpenAI-compatible**

| Var | Default | Meaning |
|-----|---------|---------|
| `TALKBACK_OPENAI_URL` | **required** | Base URL of your speech server, e.g. `http://127.0.0.1:8880/v1` for Kokoro-FastAPI. |
| `TALKBACK_OPENAI_MODEL` | **required** | Model name on that server: `kokoro` for Kokoro-FastAPI, a full model id on Speaches. |
| `TALKBACK_OPENAI_API_KEY` | — | Key sent as a bearer token. Leave unset for servers that need none. |
| `TALKBACK_OPENAI_VOICE` | auto-picked per repo | Pin a voice (`af_heart` on Kokoro). Required if the server doesn't list its voices at `GET /audio/voices`. |
| `TALKBACK_OPENAI_TIMEOUT_MS` | `180000` | Time limit per line, `5000`–`290000`. A line that takes longer is spoken by the built-in voice instead; after two in a row, the session switches to it. |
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

The server ships **instructions** (surfaced to Claude Code on connect) telling Claude to:

1. End each top-level response with a short spoken summary — never read code, logs, or long
   lists aloud, just the gist.
2. **Don't go silent during long multi-step work** — speak a one-line update at each *milestone*
   (not every tool call), so you hear progress as it happens instead of only at the end.
3. Give a spoken heads-up before slow work, then **run it in the background** so its turn ends
   and you can keep chatting — then speak the result when it finishes.
4. Keep turns short so you can interrupt between them; use `interrupt:true` to pivot when you talk.
5. Talk like a collaborator — warm, first person, no filler.

> **Note on "talk to it while it works":** Claude Code is turn-based — while it's blocked on a
> single foreground operation it isn't running, so there's no true simultaneous chat *within*
> one call. The conversational feel comes from Claude **backgrounding** slow work so turns stay
> short and control returns to you frequently. That behavior lives in the instructions above.

## License

[MIT](LICENSE) © Cory Loriot
