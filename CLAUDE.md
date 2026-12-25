# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run build      # version check, then tsc -> dist/
npm run dev        # tsc --watch
npm run typecheck  # tsc --noEmit
npm start          # node dist/index.js (speaks over stdio; expects an MCP client)
```

There is no test suite and no linter. `typecheck` is the only automated gate — but note it does **not** catch the failure modes that actually bite here (see "Testing what typecheck can't" below).

`dist/` is **intentionally committed** (see `.gitignore`) so `npm install github:jarvann/claude-talkback-mcp` works with no build step. Any source change that should reach users of the GitHub install must be built and the `dist/` output committed alongside it.

Because Claude Code loads MCP servers at startup, a rebuilt server is not live until Claude Code restarts (or `/mcp` → reconnect). Manual smoke-testing is easiest via the `mcp__talkback__*` tools already registered in this session.

## Architecture

Three files. `src/index.ts` is a thin MCP shell: it registers the tools, formats their text output, and connects a `StdioServerTransport`. `src/tts.ts` holds voice/engine behavior and all mutable state in module-level variables (`engine`, `sapiVoice`, `elevenVoiceId`). `src/ducking.ts` is self-contained and knows nothing about engines or voices. There is one server process per Claude Code window.

The repo is also a Claude Code plugin: `.claude-plugin/plugin.json` (manifest, plus `userConfig`, the settings prompted in `/plugin`), `mcpServers` in `plugin.json` (starts `dist/index.js` and maps every `userConfig` value onto the env vars below; deliberately not a root `.mcp.json`, which Claude Code would also load as this repo's project config), and `skills/talk/SKILL.md` (`/talkback:talk`). A new env var that users should set from the plugin needs a matching `userConfig` entry and `mcpServers` env mapping. Check with `claude plugin validate .`; load a working copy with `claude --plugin-dir .`. Blank plugin values arrive as empty strings, so env parsing must treat "" (and unknown values) as "use the default"; literal `${user_config.…}` placeholders are dropped at the top of `tts.ts`. The version lives in `package.json` (which `index.ts` reads) and `plugin.json`; `npm run build` fails when they differ.

The instructions in `index.ts` are the product. They are sent to Claude Code on connect and are what actually produce the conversational, milestone-narrating behavior — the tools are just plumbing. They are assembled from three parts, in this order: a line stating whether voice starts on or off, `TOOL_REFERENCE` in `index.ts` (always sent), and the talking style (`instructions/default.md`, read at startup relative to `dist/`, shipped in the npm package via `files`; replaced wholesale by `TALKBACK_INSTRUCTIONS_FILE`). Claude Code cuts server instructions at 4,096 characters, so the style stays last and the default total must leave room. Editing `instructions/default.md` changes how every user's Claude talks; keep it in sync with the README's "How the conversational behavior works" section. Keep style rules out of the `speak` description and level names out of `skills/talk/SKILL.md`: a user's own file may define something else.

Talk on/off (`set_talk`, `TALKBACK_STARTUP`) lives in `tts.ts`. `auto` starts muted only when neither the active engine (`engineAvailability()`: audio tool present, plus a key or a reachable server) nor the built-in voice can play: a fallback voice is preferred over silence. It decides again on `set_engine`, until the user makes a choice with `set_talk`. While off, the `speak` handler returns without queueing.

### Engines and the platform split

`Engine` is `"sapi" | "elevenlabs" | "openai"`. Despite the name, **`sapi` means "the OS's built-in free TTS"** — Windows SAPI via PowerShell, macOS `say`, or Linux `espeak`. It's the universal fallback and the only engine that speaks text directly; ElevenLabs and `openai` fetch MP3 bytes and hand them to a separate player process. `openai` targets any server implementing OpenAI's `POST /audio/speech` (OpenAI itself, or a self-hosted Kokoro-FastAPI via `TALKBACK_OPENAI_URL`); the generic `OPENAI_API_KEY` is only sent when that URL is OpenAI's own.

`PLATFORM` is detected once at load (`wsl` is Linux with "microsoft" in `/proc/version`). WSL is the primary target and reaches Windows audio by shelling out to `powershell.exe` — no audio passthrough needed. That's why the spec builders branch on platform rather than on engine.

Everything is fed to child processes **via stdin**, never as command-line arguments — this sidesteps all quoting and escaping problems with arbitrary spoken text. On Windows the players are inline PowerShell scripts; on macOS/Linux `ffplay` reads the stream directly.

### Queue, barge-in, and the cross-process audio lock

`speak()` is non-blocking: it tidies the text, pushes to `queue`, kicks `pump()`, and returns immediately. `pump()` drains serially, holding one `AbortController` per line. `stopSpeaking()` (and `speak({interrupt:true})`) clears the queue, aborts, and kills the child — that's barge-in.

Separately, every Claude Code window has its own process, so a **machine-wide lockfile** at `~/.claude-talkback/speaking.lock` makes agents take turns on the speakers. `playLocked()` wraps each clip. The lock is deliberately failure-tolerant in both directions: a lock whose holder PID is dead or that's older than `LOCK_MAX_HOLD_MS` gets reclaimed, and waiting longer than `LOCK_WAIT_TIMEOUT_MS` **fails open and plays anyway** — overlapping audio is considered strictly better than an agent going silent. Preserve that bias when touching this code.

### Media ducking (`ducking.ts`)

Windows/WSL only; macOS and Linux no-op by design (macOS has no public per-app ducking API, and the alternatives half-work — see the README). The C# in this file is embedded as a string and compiled by PowerShell at runtime via `Add-Type`.

Detection is **behavioral, never app-specific**: enumerate WASAPI sessions on the default render device and keep those with session state Active, a live peak above zero, and a nonzero PID. Do not add app allowlists — a browser tab, a media player, and anything else must work identically, and browsers in particular expose the session under a *renderer child* PID rather than the main window.

Three non-obvious constraints, each of which broke a working implementation during development:

- **A single `GetPeakValue` read is not enough.** It frequently lands on a silent buffer between waveform peaks and returns 0 mid-song. Peaks must be sampled over a short window and maxed, or ducking randomly no-ops.
- **`IsSystemSoundsSession()` is unreliable.** It's documented to return `S_OK`/`S_FALSE`, but returns `S_OK` for ordinary apps on at least some systems — filtering on it skips *everything*. Use pid 0 to identify the system-sounds session instead.
- **A hard kill skips the C# `finally`.** Barge-in kills the player outright, so the in-process restore never runs and the user's music would stay quiet forever. This is the worst failure this feature can have.

That last point is why volumes are journalled to `~/.claude-talkback/ducked.json` (`pid volume` per line) *before* anything is changed. `sweepStrandedDucks()` replays it after a kill and again at startup, matching on PID so it only ever restores sessions we ducked, and to the recorded level rather than an assumed 100%. Ducking is proportional throughout: an app at 55% drops to 15% *of that* and returns to 55%.

`ducking.ts` must **not** import from `tts.ts`. `tts.ts` imports this module, and the resulting cycle leaves `PLATFORM` uninitialized at module-eval time — a runtime `ReferenceError` that `tsc` does not catch. The platform is injected via `initDucking(PLATFORM)` instead. For the same reason, `STATE_DIR`/`STATE_FILE` are declared *above* `initDucking`, since `tts.ts` calls it at load and a const referenced before its declaration throws.

### Testing what typecheck can't

The bugs in this codebase are runtime and environmental, not type errors. Both the import cycle and every ducking bug above passed `tsc` cleanly. When changing playback or ducking, verify against **real audio** — play something, speak a line, and check the app's volume before/during/after, including a kill mid-sentence. Ducked state is observable by enumerating sessions from PowerShell; the journal file is readable from WSL directly.

### Conventions

All config is read from env vars once at module load through the `envInt`/`envFloat` clamping helpers; there is no config file. Errors are written to `process.stderr` prefixed `[talkback]` (stdout is the MCP transport — never write there). Empty `catch` blocks carry a short comment explaining what's being swallowed and why; keep that up. `tidyForSpeech()` strips markdown/code/URLs and hard-caps length as a last-resort guard against a long payload being read aloud.

Ducking failures are always swallowed rather than propagated — it is a nicety, and it must never prevent the voice from speaking.

`checkDependencies()` probes for the *system* audio tool the active engine needs (results cached per engine) and reports the exact install command — it's the answer to "I can't hear anything", surfaced via the `check_setup` tool and as a warning appended to every `speak` result.
