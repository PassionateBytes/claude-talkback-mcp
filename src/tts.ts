import {
  duckingEnabled,
  duckingInfo,
  duckingPlayerPS,
  duckingSapiPS,
  initDucking,
  sweepStrandedDucks,
} from "./ducking.js";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Platform = "wsl" | "windows" | "macos" | "linux" | "unknown";
export type Engine = "sapi" | "elevenlabs" | "openai";

export interface Voice {
  name: string;
  id?: string; // ElevenLabs voice_id (SAPI and OpenAI-compatible voices have no id)
  culture?: string;
  gender?: string;
  category?: string; // ElevenLabs: "premade" | "professional" | ...
}

// A plugin setting without a value can reach us as its literal placeholder, which
// would pass for a real key or URL. Treat those as unset, before anything reads them.
for (const [name, value] of Object.entries(process.env)) {
  if (value?.includes("${user_config.")) delete process.env[name];
}

function detectPlatform(): Platform {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux") {
    try {
      if (readFileSync("/proc/version", "utf8").toLowerCase().includes("microsoft")) {
        return "wsl";
      }
    } catch {
      /* /proc/version not readable — treat as plain linux */
    }
    return "linux";
  }
  return "unknown";
}

export const PLATFORM = detectPlatform();
const POWERSHELL = PLATFORM === "wsl" ? "powershell.exe" : "powershell";

initDucking(PLATFORM);

// If a previous run was killed mid-line, someone's music may still be ducked.
// Clear that before we do anything else.
sweepStrandedDucks(POWERSHELL);

const clampInt = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const envInt = (name: string, def: number, lo: number, hi: number) =>
  clampInt(parseInt(process.env[name] ?? "", 10) || def, lo, hi);
const envFloat = (name: string, def: number, lo: number, hi: number) => {
  const v = parseFloat(process.env[name] ?? "");
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def;
};

const RATE = envInt("TALKBACK_RATE", 1, -10, 10);
export const MAX_CHARS = envInt("TALKBACK_MAX_CHARS", 600, 80, 4000);

// ElevenLabs config (key is Bring-Your-Own via env).
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5"; // fastest (~75ms), half-price
const ELEVEN_FORMAT = process.env.ELEVENLABS_FORMAT || "mp3_44100_128";
const ELEVEN_FALLBACK_VOICE = "cgSgspJ2msm6clMCkdW9"; // Jessica — last resort if auto-pick can't run
const ELEVEN_ENV_VOICE = process.env.ELEVENLABS_VOICE_ID?.trim() || null; // explicit per-repo pin
const ELEVEN_SPEED = envFloat("ELEVENLABS_SPEED", 0.9, 0.7, 1.2); // <1 = slower, less rushed
const ELEVEN_STABILITY = envFloat("ELEVENLABS_STABILITY", 0.5, 0, 1);
const ELEVEN_SIMILARITY = envFloat("ELEVENLABS_SIMILARITY", 0.75, 0, 1);

const hasElevenKey = () => !!process.env.ELEVENLABS_API_KEY;

// OpenAI-compatible speech config: OpenAI itself, or any self-hosted server that
// implements POST /audio/speech (Kokoro-FastAPI, openedai-speech, LocalAI, ...).
const OPENAI_DEFAULT_URL = "https://api.openai.com/v1";
const OPENAI_URL = (process.env.TALKBACK_OPENAI_URL?.trim() || OPENAI_DEFAULT_URL).replace(/\/+$/, "");
const OPENAI_MODEL = process.env.TALKBACK_OPENAI_MODEL?.trim() || "tts-1";
const OPENAI_ENV_VOICE = process.env.TALKBACK_OPENAI_VOICE?.trim() || null; // explicit per-repo pin
const OPENAI_FALLBACK_VOICE = "alloy";
const OPENAI_SPEED = envFloat("TALKBACK_OPENAI_SPEED", 1, 0.25, 4);
// The generic OPENAI_API_KEY is only ever sent to OpenAI itself, never to a
// custom URL, so pointing the engine at some other server can't leak it.
const OPENAI_KEY =
  process.env.TALKBACK_OPENAI_API_KEY?.trim() ||
  (OPENAI_URL === OPENAI_DEFAULT_URL ? process.env.OPENAI_API_KEY?.trim() : undefined) ||
  null;
// OpenAI's built-in voices. The API has no voice-listing endpoint, so this is
// the fallback when the server doesn't offer one either.
const OPENAI_BUILTIN_VOICES = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse",
];

// Mutable runtime state.
const ENGINES: Engine[] = ["sapi", "elevenlabs", "openai"];
const ENV_ENGINE = process.env.TALKBACK_ENGINE?.trim() as Engine | undefined;
let engine: Engine =
  ENV_ENGINE && ENGINES.includes(ENV_ENGINE) ? ENV_ENGINE : hasElevenKey() ? "elevenlabs" : "sapi";
let sapiVoice: string | null = process.env.TALKBACK_VOICE?.trim() || null;
let elevenVoiceId: string = ELEVEN_ENV_VOICE ?? ELEVEN_FALLBACK_VOICE;
let openaiVoice: string = OPENAI_ENV_VOICE ?? OPENAI_FALLBACK_VOICE;

// ---- per-repo voice persistence ---------------------------------------------
// Each repo (keyed by the directory Claude Code launched us in) remembers the
// voice it was assigned, so it keeps the same "teammate" voice across restarts.
const STATE_DIR = process.env.TALKBACK_STATE_DIR || join(homedir(), ".claude-talkback");
const STATE_FILE = join(STATE_DIR, "repos.json");
const REPO_ID = process.env.TALKBACK_REPO_ID || process.cwd();

function loadRepoState(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function loadRepoVoice(forEngine: Engine): string | undefined {
  return loadRepoState()[`${forEngine}:${REPO_ID}`];
}

function saveRepoVoice(forEngine: Engine, voice: string): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const state = loadRepoState();
    state[`${forEngine}:${REPO_ID}`] = voice;
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    process.stderr.write(`[talkback] could not persist voice: ${(err as Error).message}\n`);
  }
}

const pickRandom = <T>(arr: T[]): T | undefined =>
  arr.length ? arr[Math.floor(Math.random() * arr.length)] : undefined;

// Voices safe to auto-assign: on ElevenLabs, only free-tier "premade" voices
// (professional/library voices 402 on free plans). OpenAI-compatible: English
// voices when the server labels languages (Kokoro also ships French, Japanese,
// ... voices that mangle English text), else every voice. SAPI: all installed.
function usablePool(voices: Voice[]): Voice[] {
  if (engine === "elevenlabs") {
    return voices.filter((v) => (v.category ?? "premade") === "premade" && v.id);
  }
  if (engine === "openai") {
    const english = voices.filter((v) => v.culture?.startsWith("en"));
    return english.length ? english : voices;
  }
  return voices;
}

const voiceToken = (v: Voice, forEngine: Engine): string =>
  forEngine === "elevenlabs" ? v.id ?? "" : v.name;

/** Voice tokens already assigned to OTHER repos for a given engine. */
function usedVoicesForEngine(forEngine: Engine): Set<string> {
  const mine = `${forEngine}:${REPO_ID}`;
  const prefix = `${forEngine}:`;
  const used = new Set<string>();
  for (const [key, token] of Object.entries(loadRepoState())) {
    if (key.startsWith(prefix) && key !== mine) used.add(token);
  }
  return used;
}

/** Prefer a voice no other repo is using, so projects stay distinct teammates. */
function pickFreshVoice(pool: Voice[], forEngine: Engine): Voice | undefined {
  const used = usedVoicesForEngine(forEngine);
  const fresh = pool.filter((v) => !used.has(voiceToken(v, forEngine)));
  return pickRandom(fresh.length ? fresh : pool);
}

let initialized = false;

/**
 * On first use in a repo: reuse the voice saved for this repo, or (if none)
 * randomly pick one and save it. An explicit env pin always wins and is never
 * overwritten. Safe to call repeatedly — only the first call does work.
 */
export async function ensureInitialized(): Promise<void> {
  if (initialized) return;
  initialized = true;
  try {
    if (engine === "elevenlabs") {
      if (ELEVEN_ENV_VOICE || !hasElevenKey()) return; // pinned, or can't list — keep current
      const saved = loadRepoVoice("elevenlabs");
      if (saved) {
        elevenVoiceId = saved;
        return;
      }
      const pick = pickFreshVoice(usablePool(await listVoices()), "elevenlabs");
      if (pick?.id) {
        elevenVoiceId = pick.id;
        saveRepoVoice("elevenlabs", pick.id);
        process.stderr.write(
          `[talkback] auto-assigned this repo the voice "${pick.name}" (${pick.gender ?? "?"})\n`,
        );
      }
    } else if (engine === "openai") {
      if (OPENAI_ENV_VOICE) return; // pinned via env — keep
      const saved = loadRepoVoice("openai");
      if (saved) {
        openaiVoice = saved;
        return;
      }
      const voices = await listVoices();
      // A custom server that didn't answer the voice list may not know OpenAI's
      // names, so don't save one of those for this repo; keep the default.
      if (OPENAI_URL !== OPENAI_DEFAULT_URL && !openaiVoiceCache) return;
      const pick = pickFreshVoice(usablePool(voices), "openai");
      if (pick) {
        openaiVoice = pick.name;
        saveRepoVoice("openai", pick.name);
        process.stderr.write(
          `[talkback] auto-assigned this repo the voice "${pick.name}" (${pick.gender ?? "?"})\n`,
        );
      }
    } else {
      if (sapiVoice) return; // explicit env voice — keep
      const saved = loadRepoVoice("sapi");
      if (saved) {
        sapiVoice = saved;
        return;
      }
      const pick = pickFreshVoice(usablePool(await listVoices()), "sapi");
      if (pick) {
        sapiVoice = pick.name;
        saveRepoVoice("sapi", pick.name);
      }
    }
  } catch (err) {
    process.stderr.write(`[talkback] voice init failed: ${(err as Error).message}\n`);
  }
}

/** Strip markdown/URLs/code so speech stays clean, and cap length as a safety net. */
export function tidyForSpeech(raw: string): string {
  let t = raw ?? "";
  t = t.replace(/```[\s\S]*?```/g, " "); // drop fenced code blocks entirely
  t = t.replace(/`([^`]*)`/g, "$1"); // inline code -> its text
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"); // [text](url) -> text
  t = t.replace(/https?:\/\/\S+/g, "a link"); // bare URLs
  t = t.replace(/[*_#>`]+/g, " "); // leftover markdown markers
  t = t.replace(/\s+/g, " ").trim();
  if (t.length > MAX_CHARS) t = t.slice(0, MAX_CHARS).replace(/\s+\S*$/, "") + "…";
  return t;
}

// ---- process spawning helpers -----------------------------------------------

interface Spec {
  cmd: string;
  args: string[];
}

function rateToWpm(rate: number): number {
  return clampInt(180 + rate * 20, 100, 400);
}

/** SAPI: reads the text to speak from stdin (avoids all quoting/escaping issues). */
function sapiSpec(voice: string | null): Spec | null {
  switch (PLATFORM) {
    case "wsl":
    case "windows": {
      if (duckingEnabled()) {
        return {
          cmd: POWERSHELL,
          args: ["-NoProfile", "-Command", duckingSapiPS(voice, RATE)],
        };
      }
      const select = voice ? `try { $s.SelectVoice('${voice.replace(/'/g, "''")}') } catch {}; ` : "";
      const ps =
        "Add-Type -AssemblyName System.Speech; " +
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
        select +
        `$s.Rate = ${RATE}; ` +
        "$s.Speak([Console]::In.ReadToEnd())";
      return { cmd: POWERSHELL, args: ["-NoProfile", "-Command", ps] };
    }
    case "macos": {
      const args = ["-r", String(rateToWpm(RATE)), "-f", "-"];
      if (voice) args.unshift("-v", voice);
      return { cmd: "say", args };
    }
    case "linux": {
      const args = ["--stdin", "-s", String(rateToWpm(RATE))];
      if (voice) args.push("-v", voice);
      return { cmd: "espeak", args };
    }
    default:
      return null;
  }
}

// Reads MP3 bytes from stdin into a temp file and plays them via Windows
// Media Player, blocking for the clip's natural duration. Killing the process
// (barge-in) stops playback immediately.
const MP3_PLAYER_PS = [
  "$ErrorActionPreference='Stop'",
  "$mp3=[System.IO.Path]::GetTempFileName()+'.mp3'",
  "$fs=[System.IO.File]::Create($mp3)",
  "[Console]::OpenStandardInput().CopyTo($fs)",
  "$fs.Close()",
  "Add-Type -AssemblyName PresentationCore",
  "$pl=New-Object System.Windows.Media.MediaPlayer",
  "$pl.Open([System.Uri]$mp3)",
  "$n=0; while(-not $pl.NaturalDuration.HasTimeSpan -and $n -lt 150){Start-Sleep -Milliseconds 20;$n++}",
  "$ms=if($pl.NaturalDuration.HasTimeSpan){[int]$pl.NaturalDuration.TimeSpan.TotalMilliseconds}else{6000}",
  "$pl.Play(); Start-Sleep -Milliseconds ($ms+500)",
  "$pl.Stop(); $pl.Close()",
  "Remove-Item $mp3 -ErrorAction SilentlyContinue",
].join("; ");

function mp3PlayerSpec(): Spec | null {
  if (PLATFORM === "wsl" || PLATFORM === "windows") {
    const ps = duckingEnabled() ? duckingPlayerPS("mp3") : MP3_PLAYER_PS;
    return { cmd: POWERSHELL, args: ["-NoProfile", "-Command", ps] };
  }
  if (PLATFORM === "macos") return { cmd: "ffplay", args: ["-nodisp", "-autoexit", "-"] };
  if (PLATFORM === "linux") return { cmd: "ffplay", args: ["-nodisp", "-autoexit", "-"] };
  return null;
}

// ---- playback queue (non-blocking, interruptible) ---------------------------

let playing = false;
let currentChild: ChildProcess | null = null;
let currentAbort: AbortController | null = null;
const queue: Array<{ text: string; voice?: string }> = [];

function runPlayer(spec: Spec | null, input: Buffer, abort: AbortController): Promise<void> {
  return new Promise((resolve) => {
    if (!spec || abort.signal.aborted) return resolve();
    let child: ChildProcess;
    try {
      child = spawn(spec.cmd, spec.args, { stdio: ["pipe", "ignore", "ignore"] });
    } catch (err) {
      process.stderr.write(`[talkback] spawn failed: ${(err as Error).message}\n`);
      return resolve();
    }
    currentChild = child;
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    };
    abort.signal.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      abort.signal.removeEventListener("abort", onAbort);
      resolve();
    };
    child.on("error", (err: Error) => {
      process.stderr.write(`[talkback] player error: ${err.message}\n`);
      done();
    });
    child.on("exit", done);
    child.stdin?.end(input);
  });
}

type ElevenErrorCode =
  | "no_key"
  | "quota_exceeded"
  | "unauthorized"
  | "payment_required"
  | "rate_limited"
  | "http_error"
  | "network";

class ElevenError extends Error {
  code: ElevenErrorCode;
  constructor(message: string, code: ElevenErrorCode) {
    super(message);
    this.code = code;
  }
}

// A "fatal" error means retrying ElevenLabs this session is pointless (out of
// characters, bad/missing key) — so we permanently drop to SAPI. Transient or
// voice-specific errors (rate limit, a tier-locked voice) only fall back for
// the one line and keep ElevenLabs active for the next.
function isFatalElevenError(err: unknown): boolean {
  return (
    err instanceof ElevenError &&
    (err.code === "quota_exceeded" || err.code === "unauthorized" || err.code === "no_key")
  );
}

function fallbackNotice(err: unknown): string {
  const code = err instanceof ElevenError ? err.code : "network";
  if (code === "quota_exceeded")
    return "Heads up — ElevenLabs is out of characters for now, so I'm switching to the local voice.";
  if (code === "no_key" || code === "unauthorized")
    return "The ElevenLabs key isn't working, so I'm switching to the local voice.";
  return "ElevenLabs hit a snag, switching to the local voice.";
}

async function fetchEleven(text: string, voiceId: string, signal: AbortSignal): Promise<Buffer> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new ElevenError("ELEVENLABS_API_KEY not set", "no_key");
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=${ELEVEN_FORMAT}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify({
        text,
        model_id: ELEVEN_MODEL,
        voice_settings: {
          stability: ELEVEN_STABILITY,
          similarity_boost: ELEVEN_SIMILARITY,
          speed: ELEVEN_SPEED,
        },
      }),
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new ElevenError(`network error: ${(err as Error).message}`, "network");
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let detailStatus = "";
    try {
      detailStatus = JSON.parse(body)?.detail?.status ?? "";
    } catch {
      /* body wasn't JSON */
    }
    const code: ElevenErrorCode =
      detailStatus === "quota_exceeded"
        ? "quota_exceeded"
        : res.status === 401
          ? "unauthorized"
          : res.status === 402
            ? "payment_required"
            : res.status === 429
              ? "rate_limited"
              : "http_error";
    throw new ElevenError(`HTTP ${res.status} ${body.slice(0, 160)}`, code);
  }
  return Buffer.from(await res.arrayBuffer());
}

type OpenAIErrorCode = "unreachable" | "unauthorized" | "quota_exceeded" | "rate_limited" | "http_error";

class OpenAIError extends Error {
  code: OpenAIErrorCode;
  constructor(message: string, code: OpenAIErrorCode) {
    super(message);
    this.code = code;
  }
}

// An unreachable server, a rejected key, or an exhausted quota would fail every
// line the same way, so those drop to SAPI for the session. Anything else only
// falls back for the one line.
function isFatalOpenAIError(err: unknown): boolean {
  return (
    err instanceof OpenAIError &&
    (err.code === "unreachable" || err.code === "unauthorized" || err.code === "quota_exceeded")
  );
}

function openaiFallbackNotice(err: unknown): string {
  const code = err instanceof OpenAIError ? err.code : "http_error";
  if (code === "unreachable") return "I can't reach the speech server, so I'm switching to the local voice.";
  if (code === "unauthorized") return "The speech server rejected the API key, so I'm switching to the local voice.";
  if (code === "quota_exceeded") return "The speech API is out of quota, so I'm switching to the local voice.";
  return "The speech server hit a snag, switching to the local voice.";
}

async function fetchOpenAI(text: string, voice: string, signal: AbortSignal): Promise<Buffer> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "audio/mpeg" };
  if (OPENAI_KEY) headers.authorization = `Bearer ${OPENAI_KEY}`;
  let res: Response;
  try {
    res = await fetch(`${OPENAI_URL}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: OPENAI_MODEL,
        input: text,
        voice,
        response_format: "mp3",
        speed: OPENAI_SPEED,
      }),
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new OpenAIError(`can't reach ${OPENAI_URL}: ${(err as Error).message}`, "unreachable");
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let errorCode = "";
    try {
      errorCode = JSON.parse(body)?.error?.code ?? "";
    } catch {
      /* body wasn't JSON */
    }
    const code: OpenAIErrorCode =
      errorCode === "insufficient_quota"
        ? "quota_exceeded"
        : res.status === 401
          ? "unauthorized"
          : res.status === 429
            ? "rate_limited"
            : "http_error";
    throw new OpenAIError(`HTTP ${res.status} ${body.slice(0, 160)}`, code);
  }
  return Buffer.from(await res.arrayBuffer());
}

// ---- cross-process audio lock ----------------------------------------------
// Every Claude Code window runs its own talkback process. Without coordination
// they'd play audio simultaneously and talk over each other. A shared lockfile
// makes all instances on this machine take turns on the speakers — one voice at
// a time. Crash-safe: a lock whose holder PID is dead (or is very old) is
// reclaimed, and waiting never mutes an agent for longer than the timeout.
const LOCK_FILE = join(STATE_DIR, "speaking.lock");
const LOCK_MAX_HOLD_MS = 60_000; // reclaim a lock held longer than this (stuck holder)
const LOCK_WAIT_TIMEOUT_MS = 30_000; // fail open after this so no agent is ever muted
const AUDIO_LOCK_DISABLED = process.env.TALKBACK_NO_AUDIO_LOCK === "1";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, just not ours to signal
  }
}

function readLock(): { pid: number; ts: number } | null {
  try {
    return JSON.parse(readFileSync(LOCK_FILE, "utf8")) as { pid: number; ts: number };
  } catch {
    return null;
  }
}

function writeLock(): boolean {
  try {
    const fd = openSync(LOCK_FILE, "wx"); // atomic exclusive create — fails if it exists
    closeSync(fd);
    writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

function tryAcquireLock(): boolean {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
  } catch {
    /* ignore */
  }
  if (writeLock()) return true;
  // Held by someone — reclaim if that holder is dead or the lock is stale.
  const cur = readLock();
  const stale = !cur || Date.now() - cur.ts > LOCK_MAX_HOLD_MS || !pidAlive(cur.pid);
  if (stale) {
    try {
      unlinkSync(LOCK_FILE);
    } catch {
      /* someone else got there first */
    }
    return writeLock();
  }
  return false;
}

const lockDebug = (msg: string) => {
  if (process.env.TALKBACK_DEBUG_LOCK) {
    process.stderr.write(`[talkback] audio-lock ${msg} pid=${process.pid} t=${Date.now()}\n`);
  }
};

async function acquireAudioLock(signal: AbortSignal): Promise<void> {
  if (AUDIO_LOCK_DISABLED) return;
  const start = Date.now();
  while (!tryAcquireLock()) {
    if (signal.aborted) return;
    if (Date.now() - start > LOCK_WAIT_TIMEOUT_MS) {
      lockDebug("timeout-open"); // fail open — better to overlap than go silent
      return;
    }
    await sleep(90 + Math.floor(Math.random() * 90)); // jitter avoids a thundering herd
  }
  lockDebug(`acquired (waited ${Date.now() - start}ms)`);
}

function releaseAudioLock(): void {
  if (AUDIO_LOCK_DISABLED) return;
  const cur = readLock();
  if (cur && cur.pid === process.pid) {
    try {
      unlinkSync(LOCK_FILE);
    } catch {
      /* already gone */
    }
    lockDebug("released");
  }
}

/** Play one clip while holding the machine-wide audio lock, so agents take turns. */
async function playLocked(spec: Spec | null, input: Buffer, abort: AbortController): Promise<void> {
  await acquireAudioLock(abort.signal);
  try {
    await runPlayer(spec, input, abort);
  } finally {
    releaseAudioLock();
  }
}

async function pump(): Promise<void> {
  if (playing) return;
  playing = true;
  await ensureInitialized();
  while (queue.length > 0) {
    const item = queue.shift()!;
    const abort = new AbortController();
    currentAbort = abort;
    try {
      if (engine === "elevenlabs") {
        let audio: Buffer | null = null;
        try {
          audio = await fetchEleven(item.text, item.voice || elevenVoiceId, abort.signal);
        } catch (err) {
          if (abort.signal.aborted) continue;
          const fatal = isFatalElevenError(err);
          process.stderr.write(
            `[talkback] ElevenLabs failed (${(err as Error).message})` +
              (fatal ? " — auto-switching to SAPI for the session\n" : "; SAPI for this line\n"),
          );
          if (fatal) {
            engine = "sapi"; // stay on SAPI; stop retrying the exhausted/broken API
            await playLocked(sapiSpec(null), Buffer.from(fallbackNotice(err), "utf8"), abort);
          }
        }
        if (abort.signal.aborted) continue;
        if (audio) {
          await playLocked(mp3PlayerSpec(), audio, abort);
        } else {
          await playLocked(sapiSpec(null), Buffer.from(item.text, "utf8"), abort);
        }
      } else if (engine === "openai") {
        let audio: Buffer | null = null;
        try {
          audio = await fetchOpenAI(item.text, item.voice || openaiVoice, abort.signal);
        } catch (err) {
          if (abort.signal.aborted) continue;
          const fatal = isFatalOpenAIError(err);
          process.stderr.write(
            `[talkback] OpenAI-compatible TTS failed (${(err as Error).message})` +
              (fatal ? " — auto-switching to SAPI for the session\n" : "; SAPI for this line\n"),
          );
          if (fatal) {
            engine = "sapi";
            await playLocked(sapiSpec(null), Buffer.from(openaiFallbackNotice(err), "utf8"), abort);
          }
        }
        if (abort.signal.aborted) continue;
        if (audio) {
          await playLocked(mp3PlayerSpec(), audio, abort);
        } else {
          await playLocked(sapiSpec(null), Buffer.from(item.text, "utf8"), abort);
        }
      } else {
        await playLocked(sapiSpec(item.voice ?? sapiVoice), Buffer.from(item.text, "utf8"), abort);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        process.stderr.write(`[talkback] playback error: ${(err as Error).message}\n`);
      }
    } finally {
      currentChild = null;
      currentAbort = null;
    }
  }
  playing = false;
}

export interface SpeakOptions {
  interrupt?: boolean;
  voice?: string; // SAPI or OpenAI-compatible voice name, or resolved ElevenLabs voice_id
}

/** Queue a line to be spoken. Returns immediately (non-blocking). */
export function speak(raw: string, opts: SpeakOptions = {}): { spoken: string; skipped: boolean } {
  const text = tidyForSpeech(raw);
  if (!text) return { spoken: "", skipped: true };
  if (opts.interrupt) stopSpeaking();
  queue.push({ text, voice: opts.voice });
  void pump();
  return { spoken: text, skipped: false };
}

/** Cut off any in-progress speech and clear the queue. */
export function stopSpeaking(): void {
  queue.length = 0;
  currentAbort?.abort();
  if (currentChild) {
    try {
      currentChild.kill();
    } catch {
      /* already gone */
    }
    currentChild = null;
    // The killed player never ran its restore, so any app it ducked is stranded
    // quiet until we put it back.
    sweepStrandedDucks(POWERSHELL);
  }
}

// ---- engine + voice management ----------------------------------------------

export function getEngine(): Engine {
  return engine;
}

/** Switch engine at runtime. Returns false for an unknown engine name. */
export function setEngine(e: string): boolean {
  if (!ENGINES.includes(e as Engine)) return false;
  engine = e as Engine;
  return true;
}

function runCapture(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.on("error", reject);
    child.on("exit", (code: number | null) =>
      code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`)),
    );
  });
}

let elevenVoiceCache: Voice[] | null = null;

// The "sapi" engine is really "the OS's built-in, free TTS": PowerShell/SAPI on
// Windows, the `say` command on macOS, espeak on Linux. Enumerate whichever
// applies so voice selection + auto-pick work everywhere, not just Windows.
async function listSapiVoices(): Promise<Voice[]> {
  if (PLATFORM === "wsl" || PLATFORM === "windows") {
    const ps =
      "Add-Type -AssemblyName System.Speech; " +
      "(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | " +
      "ForEach-Object { $i = $_.VoiceInfo; \"$($i.Name)|$($i.Culture)|$($i.Gender)\" }";
    const out = await runCapture(POWERSHELL, ["-NoProfile", "-Command", ps]);
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [name, culture, gender] = l.split("|");
        return { name, culture, gender };
      });
  }
  if (PLATFORM === "macos") {
    // `say -v '?'` -> "Samantha           en_US    # Hello, my name is Samantha."
    const out = await runCapture("say", ["-v", "?"]);
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const m = l.match(/^(.+?)\s{2,}([a-z]{2}[-_][A-Z]{2})/);
        return m ? { name: m[1].trim(), culture: m[2] } : { name: l.split(/\s{2,}/)[0] };
      })
      .filter((v) => v.name);
  }
  if (PLATFORM === "linux") {
    // `espeak --voices` -> columns; the 4th (index 3) is the voice name.
    const out = await runCapture("espeak", ["--voices"]);
    return out
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((c) => c.length >= 4)
      .map((c) => ({ name: c[3], culture: c[1] }));
  }
  return [];
}

async function listElevenVoices(): Promise<Voice[]> {
  if (!hasElevenKey()) return [];
  if (elevenVoiceCache) return elevenVoiceCache;
  const res = await fetch("https://api.elevenlabs.io/v1/voices", {
    headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY! },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    voices?: Array<{
      name: string;
      voice_id: string;
      category?: string;
      labels?: Record<string, string>;
    }>;
  };
  elevenVoiceCache = (data.voices || []).map((v) => ({
    name: v.name,
    id: v.voice_id,
    category: v.category,
    gender: v.labels?.gender,
  }));
  return elevenVoiceCache;
}

let openaiVoiceCache: Voice[] | null = null;

// Kokoro's voice ids encode language and gender in the prefix: "af_heart" is
// American English female, "bm_george" British English male, "ff_siwis" French.
const KOKORO_LANGS: Record<string, string> = {
  a: "en-US", b: "en-GB", e: "es", f: "fr", h: "hi", i: "it", j: "ja", p: "pt-BR", z: "zh",
};

function kokoroVoice(name: string): Voice {
  const m = name.match(/^([a-z])([fm])_/);
  if (!m) return { name };
  return { name, culture: KOKORO_LANGS[m[1]], gender: m[2] === "f" ? "female" : "male" };
}

// OpenAI has no voice-listing endpoint, but several compatible servers expose
// GET /audio/voices: Kokoro-FastAPI returns {"voices": [{"id": "af_heart"}, ...]},
// Speaches adds a "language" per voice. Use it when present, else fall back to
// OpenAI's built-in set.
async function listOpenAIVoices(): Promise<Voice[]> {
  if (openaiVoiceCache) return openaiVoiceCache;
  let listed: Voice[] = [];
  if (OPENAI_URL !== OPENAI_DEFAULT_URL) {
    try {
      const res = await fetch(`${OPENAI_URL}/audio/voices`, {
        headers: OPENAI_KEY ? { authorization: `Bearer ${OPENAI_KEY}` } : {},
      });
      if (res.ok) {
        const data = (await res.json()) as {
          voices?: Array<string | { id?: string; name?: string; language?: string }>;
        };
        for (const v of data.voices ?? []) {
          const name = typeof v === "string" ? v : v?.id ?? v?.name;
          if (!name) continue;
          const voice = kokoroVoice(name);
          if (typeof v !== "string" && v.language && !voice.culture) voice.culture = v.language;
          listed.push(voice);
        }
      }
    } catch {
      /* server has no voice list — use the built-in names */
    }
  }
  // Only a real server answer is cached, so a server that was briefly down gets asked again.
  if (listed.length) return (openaiVoiceCache = listed);
  return OPENAI_BUILTIN_VOICES.map(kokoroVoice);
}

/** Enumerate voices for the active engine. */
export async function listVoices(): Promise<Voice[]> {
  try {
    if (engine === "elevenlabs") return await listElevenVoices();
    if (engine === "openai") return await listOpenAIVoices();
    return await listSapiVoices();
  } catch (err) {
    process.stderr.write(`[talkback] listVoices failed: ${(err as Error).message}\n`);
    return [];
  }
}

function matchVoice(voices: Voice[], query: string): Voice | null {
  const q = query.trim().toLowerCase();
  return (
    voices.find((v) => v.name.toLowerCase() === q || v.id?.toLowerCase() === q) ??
    voices.find((v) => v.name.toLowerCase().includes(q)) ??
    null
  );
}

/** Resolve a query to a concrete voice token for the active engine WITHOUT changing the default. */
export async function resolveVoice(query: string): Promise<string | null> {
  const match = matchVoice(await listVoices(), query);
  if (!match) return null;
  return engine === "elevenlabs" ? match.id ?? null : match.name;
}

function applyVoice(v: Voice): void {
  if (engine === "elevenlabs") {
    if (!v.id) return;
    elevenVoiceId = v.id;
    saveRepoVoice("elevenlabs", v.id);
  } else if (engine === "openai") {
    openaiVoice = v.name;
    saveRepoVoice("openai", v.name);
  } else {
    sapiVoice = v.name;
    saveRepoVoice("sapi", v.name);
  }
}

/**
 * Set the active voice for the current engine and remember it for this repo.
 * Accepts:
 *  - an exact name/id or partial name ("brian", "jessica")
 *  - a gender ("female" / "male") — picks a random voice of that gender
 *  - "random" / "any" / "surprise me" — picks any usable voice
 * Returns the chosen Voice (name + gender), or null if nothing matched.
 */
export async function setVoice(query: string): Promise<Voice | null> {
  const q = query.trim().toLowerCase();
  const voices = await listVoices();
  const pool = usablePool(voices);
  const wantGender = /\bfemale\b|\bwoman\b/.test(q)
    ? "female"
    : /\bmale\b|\bman\b/.test(q)
      ? "male"
      : null;
  const wantRandom = /\brandom\b|\bany\b|surprise/.test(q);

  let match: Voice | null = null;
  if (wantGender || wantRandom) {
    const filtered = wantGender
      ? pool.filter((v) => (v.gender ?? "").toLowerCase().startsWith(wantGender))
      : pool;
    match = pickRandom(filtered) ?? null;
  }
  if (!match) match = matchVoice(voices, query); // explicit name/id (may be non-premade)
  if (!match) return null;
  applyVoice(match);
  return match;
}

export function getActiveVoice(): string | null {
  if (engine === "elevenlabs") return elevenVoiceId;
  if (engine === "openai") return openaiVoice;
  return sapiVoice;
}

/** The currently active voice, with gender if known. */
export async function getActiveVoiceInfo(): Promise<Voice | null> {
  const active = getActiveVoice();
  if (!active) return null;
  const voices = await listVoices();
  return voices.find((v) => v.id === active || v.name === active) ?? { name: active };
}

export interface RepoVoiceEntry {
  repo: string;
  engine: Engine;
  name: string;
  gender?: string;
  current: boolean;
}

/**
 * The central registry: every repo that has picked a voice, with the voice
 * resolved to a display name. Lets you see what's assigned where and what's
 * already in use across projects.
 */
export async function getRepoRegistry(): Promise<RepoVoiceEntry[]> {
  const state = loadRepoState();
  const elevenById = new Map<string, Voice>();
  const sapiByName = new Map<string, Voice>();
  const openaiByName = new Map<string, Voice>();
  try {
    if (hasElevenKey()) for (const v of await listElevenVoices()) if (v.id) elevenById.set(v.id, v);
  } catch {
    /* eleven list unavailable — fall back to raw ids */
  }
  try {
    for (const v of await listSapiVoices()) sapiByName.set(v.name, v);
  } catch {
    /* sapi list unavailable */
  }
  try {
    for (const v of await listOpenAIVoices()) openaiByName.set(v.name, v);
  } catch {
    /* openai-compatible list unavailable */
  }
  const rows: RepoVoiceEntry[] = [];
  for (const [key, token] of Object.entries(state)) {
    const sep = key.indexOf(":");
    const eng = key.slice(0, sep) as Engine;
    const repo = key.slice(sep + 1);
    const resolved =
      eng === "elevenlabs"
        ? elevenById.get(token)
        : eng === "openai"
          ? openaiByName.get(token)
          : sapiByName.get(token);
    rows.push({
      repo,
      engine: eng,
      name: resolved?.name ?? token,
      gender: resolved?.gender,
      current: repo === REPO_ID && eng === engine,
    });
  }
  return rows.sort((a, b) => a.repo.localeCompare(b.repo));
}

/** One-line description of whether media ducking is active on this platform. */
export function duckingStatus(): string {
  return duckingInfo();
}

export function backendInfo(): string {
  if (engine === "elevenlabs") {
    return `elevenlabs (voice=${elevenVoiceId}, model=${ELEVEN_MODEL}, key=${hasElevenKey() ? "set" : "MISSING"})`;
  }
  if (engine === "openai") {
    return `openai (url=${OPENAI_URL}, voice=${openaiVoice}, model=${OPENAI_MODEL}, key=${OPENAI_KEY ? "set" : "none"})`;
  }
  return `sapi (voice=${sapiVoice ?? "system default"}, rate=${RATE}) on ${PLATFORM}`;
}

// ---- dependency / setup diagnostics -----------------------------------------
// The audio backend is a system tool, not an npm dependency. Windows/WSL ship
// everything (PowerShell + built-in speech); macOS/Linux need a tool or two.
// We probe for it so the MCP can tell the user exactly what's missing.

export interface DepStatus {
  platform: Platform;
  engine: Engine;
  backend: string; // command the active engine relies on
  found: boolean;
  install: string | null; // how to install it, if missing
  note: string;
}

function commandExists(cmd: string): boolean {
  if (!cmd) return false;
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function requiredBackend(forEngine: Engine): { cmd: string; install: string | null; note: string } {
  if (PLATFORM === "wsl" || PLATFORM === "windows") {
    return {
      cmd: POWERSHELL,
      install: null,
      note: "PowerShell (built into Windows) drives SAPI speech and MP3 playback — no extra install.",
    };
  }
  if (PLATFORM === "macos") {
    return forEngine !== "sapi"
      ? {
          cmd: "ffplay",
          install: "brew install ffmpeg",
          note: "MP3 playback (ElevenLabs, OpenAI-compatible) uses ffplay (part of ffmpeg).",
        }
      : { cmd: "say", install: null, note: "Local speech uses the built-in macOS 'say' command." };
  }
  if (PLATFORM === "linux") {
    return forEngine !== "sapi"
      ? {
          cmd: "ffplay",
          install: "sudo apt install ffmpeg",
          note: "MP3 playback (ElevenLabs, OpenAI-compatible) uses ffplay (part of ffmpeg).",
        }
      : { cmd: "espeak", install: "sudo apt install espeak", note: "Local speech uses espeak." };
  }
  return { cmd: "", install: null, note: "Unrecognized platform — no audio backend available." };
}

const depCache = new Map<Engine, DepStatus>();

/** Whether the audio backend the given engine needs is installed. Cached. */
export function checkDependencies(forEngine: Engine = engine): DepStatus {
  const cached = depCache.get(forEngine);
  if (cached) return cached;
  const req = requiredBackend(forEngine);
  const found = req.cmd ? commandExists(req.cmd) : false;
  const status: DepStatus = {
    platform: PLATFORM,
    engine: forEngine,
    backend: req.cmd || "(none)",
    found,
    install: found ? null : req.install,
    note: req.note,
  };
  depCache.set(forEngine, status);
  return status;
}

/** A one-line warning if the active engine's audio backend is missing, else null. */
export function missingDependencyWarning(forEngine: Engine = engine): string | null {
  const s = checkDependencies(forEngine);
  if (s.found) return null;
  const how = s.install ? ` Install it with: ${s.install}` : "";
  return `Audio backend "${s.backend}" wasn't found on this ${s.platform} system, so speech can't play.${how}`;
}

// ---- talk on/off ------------------------------------------------------------
// Voice can be switched off for a session without unloading the server.
// TALKBACK_STARTUP picks the initial state: "on", "off", or "auto" (off only when
// neither the active engine nor the built-in voice can play on this machine), so
// one shared configuration stays quiet on machines without any audio tools.

export type Startup = "auto" | "on" | "off";

const STARTUP: Startup = (() => {
  const v = (process.env.TALKBACK_STARTUP ?? "").trim().toLowerCase();
  return v === "on" || v === "off" ? v : "auto";
})();

const PROBE_TIMEOUT_MS = 2000;

let talkEnabled = true;
let talkReason = "";
let talkFromAuto = false; // the current state was decided by "auto", not by the user

/**
 * Whether the active engine can speak here: its audio tool is installed and,
 * for cloud or server engines, a key is configured or the server answers.
 */
export async function engineAvailability(): Promise<{ ok: boolean; reason: string }> {
  const deps = checkDependencies(engine);
  if (!deps.found) return { ok: false, reason: `audio backend "${deps.backend}" not found` };
  if (engine === "elevenlabs" && !hasElevenKey()) {
    return { ok: false, reason: "ELEVENLABS_API_KEY not set" };
  }
  if (engine === "openai") {
    if (OPENAI_URL === OPENAI_DEFAULT_URL) {
      if (!OPENAI_KEY) return { ok: false, reason: "no OpenAI API key set" };
    } else {
      try {
        // Any HTTP answer means the server is up; the status doesn't matter.
        await fetch(OPENAI_URL, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      } catch {
        return { ok: false, reason: `speech server ${OPENAI_URL} not reachable` };
      }
    }
  }
  return { ok: true, reason: `${engine} engine ready` };
}

/** Apply TALKBACK_STARTUP. Call once before the server announces its instructions. */
export async function initTalkState(): Promise<void> {
  if (STARTUP === "on" || STARTUP === "off") {
    talkEnabled = STARTUP === "on";
    talkReason = `TALKBACK_STARTUP=${STARTUP}`;
    return;
  }
  talkFromAuto = true;
  await recheckAutoTalk();
}

/** Decide on/off again, e.g. after an engine switch. A choice made by the user stays. */
export async function recheckAutoTalk(): Promise<void> {
  if (!talkFromAuto) return;
  const a = await engineAvailability();
  if (!talkFromAuto) return; // set_talk ran while we waited
  const builtIn = checkDependencies("sapi").found;
  talkEnabled = a.ok || builtIn;
  talkReason = `auto: ${a.reason}${!a.ok && builtIn ? ", but the built-in voice is available" : ""}`;
}

export function isTalkEnabled(): boolean {
  return talkEnabled;
}

export function talkStatus(): string {
  return `${talkEnabled ? "on" : "off"} (${talkReason})`;
}

export function talkReasonText(): string {
  return talkReason;
}

/** Turn voice on or off. Turning it off also cuts any line in progress. */
export function setTalk(enabled: boolean): void {
  talkEnabled = enabled;
  talkFromAuto = false;
  talkReason = "set in this session";
  if (!enabled) stopSpeaking();
}
