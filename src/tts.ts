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
export type Engine = "sapi" | "elevenlabs" | "voicebox";

export interface Voice {
  name: string;
  id?: string; // ElevenLabs voice_id (SAPI voices have no id)
  culture?: string;
  gender?: string;
  category?: string; // ElevenLabs: "premade" | "professional" | ...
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
const MAX_CHARS = envInt("TALKBACK_MAX_CHARS", 600, 80, 4000);

// ElevenLabs config (key is Bring-Your-Own via env).
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5"; // fastest (~75ms), half-price
const ELEVEN_FORMAT = process.env.ELEVENLABS_FORMAT || "mp3_44100_128";
const ELEVEN_FALLBACK_VOICE = "cgSgspJ2msm6clMCkdW9"; // Jessica — last resort if auto-pick can't run
const ELEVEN_ENV_VOICE = process.env.ELEVENLABS_VOICE_ID?.trim() || null; // explicit per-repo pin
const ELEVEN_SPEED = envFloat("ELEVENLABS_SPEED", 0.9, 0.7, 1.2); // <1 = slower, less rushed
const ELEVEN_STABILITY = envFloat("ELEVENLABS_STABILITY", 0.5, 0, 1);
const ELEVEN_SIMILARITY = envFloat("ELEVENLABS_SIMILARITY", 0.75, 0, 1);

const hasElevenKey = () => !!process.env.ELEVENLABS_API_KEY;

// VoiceBox config (https://github.com/jamiepine/voicebox) — a free, local,
// open-source neural TTS app. We talk to the REST API its desktop app hosts.
// From WSL the app runs on the Windows side: localhost reaches it under
// mirrored networking; otherwise point TALKBACK_VOICEBOX_URL at the host IP.
const VOICEBOX_URL = (process.env.TALKBACK_VOICEBOX_URL || "http://127.0.0.1:17493").replace(
  /\/+$/,
  "",
);
const VOICEBOX_ENV_PROFILE = process.env.TALKBACK_VOICEBOX_PROFILE?.trim() || null; // explicit per-repo pin
// Generation is async, so we poll for the clip. The default ceiling is generous
// because the first request after launch also loads the model onto the GPU;
// steady-state generation is a few seconds.
const VOICEBOX_POLL_MS = envInt("TALKBACK_VOICEBOX_POLL_MS", 400, 100, 5000);
const VOICEBOX_TIMEOUT_MS = envInt("TALKBACK_VOICEBOX_TIMEOUT_MS", 180_000, 5_000, 900_000);
// Which of VoiceBox's models generates the audio. This matters enormously for a
// tool built on short conversational asides: measured on an RTX 3090, Qwen3-TTS
// takes 10-40s per line (3-5x SLOWER than the speech it produces, so queued
// lines fall progressively further behind), while LuxTTS returns in under a
// second regardless of length -- faster than realtime -- and still clones a
// voice profile. So LuxTTS is the default rather than the app's own, which is
// Qwen. Set to "" to defer to whatever the profile specifies.
const VOICEBOX_ENGINE = (process.env.TALKBACK_VOICEBOX_ENGINE ?? "luxtts").trim();

// A VoiceBox profile built on a PRESET voice is locked to that voice's own model
// -- asking for any other engine is rejected outright ("Preset profile ... only
// supports engine 'kokoro'"). Cloned profiles have no such constraint. Populated
// from /profiles, so we only ever request an engine the profile will accept.
const voiceboxProfileEngine = new Map<string, string | null>();
// Each profile's language, also from /profiles. /generate assumes English if it isn't sent.
const voiceboxProfileLanguage = new Map<string, string>();

/** The engine to request for a profile: its locked one if preset, else our default. */
function voiceboxEngineFor(profileId: string): string {
  return voiceboxProfileEngine.get(profileId) ?? VOICEBOX_ENGINE;
}

// Mutable runtime state.
// The OS's built-in voice is always the default: it's free, offline, and works
// everywhere with no setup. ElevenLabs and VoiceBox are opt-in via
// TALKBACK_ENGINE -- a present API key is NOT enough on its own, so nobody
// starts spending credits (or waiting on local inference) without asking for it.
let engine: Engine = (process.env.TALKBACK_ENGINE as Engine) || "sapi";
let sapiVoice: string | null = process.env.TALKBACK_VOICE?.trim() || null;
let elevenVoiceId: string = ELEVEN_ENV_VOICE ?? ELEVEN_FALLBACK_VOICE;
let voiceboxProfileId: string | null = VOICEBOX_ENV_PROFILE;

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
// (professional/library voices 402 on free plans). VoiceBox: any profile with
// an id. SAPI: all installed voices.
function usablePool(voices: Voice[]): Voice[] {
  if (engine === "elevenlabs") {
    return voices.filter((v) => (v.category ?? "premade") === "premade" && v.id);
  }
  if (engine === "voicebox") return voices.filter((v) => v.id);
  return voices;
}

const voiceToken = (v: Voice, forEngine: Engine): string =>
  forEngine === "sapi" ? v.name : v.id ?? "";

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

let initPromise: Promise<void> | null = null;

/**
 * On first use in a repo: reuse the voice saved for this repo, or (if none)
 * randomly pick one and save it. An explicit env pin always wins and is never
 * overwritten. Safe to call repeatedly — the work runs once per engine, and
 * callers that arrive while it is still running wait for it. Without that wait,
 * a line spoken during startup would see no voice yet, which VoiceBox treats as
 * "no profiles" and answers by dropping to SAPI for the session.
 */
export function ensureInitialized(): Promise<void> {
  return (initPromise ??= initializeVoice());
}

async function initializeVoice(): Promise<void> {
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
    } else if (engine === "voicebox") {
      if (VOICEBOX_ENV_PROFILE) return; // pinned via env — keep
      const saved = loadRepoVoice("voicebox");
      const voices = await listVoices();
      // Keep the saved profile unless the app's list shows it was deleted. An empty
      // list proves nothing: listVoices also returns one when the app is unreachable.
      if (saved && (voices.length === 0 || voices.some((v) => v.id === saved))) {
        voiceboxProfileId = saved;
        return;
      }
      const pick = pickFreshVoice(usablePool(voices), "voicebox");
      if (pick?.id) {
        voiceboxProfileId = pick.id;
        saveRepoVoice("voicebox", pick.id);
        process.stderr.write(
          `[talkback] auto-assigned this repo the VoiceBox profile "${pick.name}"\n`,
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

// Reads audio bytes from stdin into a temp file and plays them via Windows
// Media Player, blocking for the clip's natural duration. Killing the process
// (barge-in) stops playback immediately. The extension matters to MediaPlayer's
// format sniffing, so it's parameterized (mp3 for ElevenLabs, wav for VoiceBox).
const audioPlayerPS = (ext: string) =>
  [
    "$ErrorActionPreference='Stop'",
    `$clip=[System.IO.Path]::GetTempFileName()+'.${ext}'`,
    "$fs=[System.IO.File]::Create($clip)",
    "[Console]::OpenStandardInput().CopyTo($fs)",
    "$fs.Close()",
    "Add-Type -AssemblyName PresentationCore",
    "$pl=New-Object System.Windows.Media.MediaPlayer",
    "$pl.Open([System.Uri]$clip)",
    "$n=0; while(-not $pl.NaturalDuration.HasTimeSpan -and $n -lt 150){Start-Sleep -Milliseconds 20;$n++}",
    "$ms=if($pl.NaturalDuration.HasTimeSpan){[int]$pl.NaturalDuration.TimeSpan.TotalMilliseconds}else{6000}",
    "$pl.Play(); Start-Sleep -Milliseconds ($ms+500)",
    "$pl.Stop(); $pl.Close()",
    "Remove-Item $clip -ErrorAction SilentlyContinue",
  ].join("; ");

function audioPlayerSpec(ext: string): Spec | null {
  if (PLATFORM === "wsl" || PLATFORM === "windows") {
    // VoiceBox can return WAV where ElevenLabs returns MP3, and MediaPlayer
    // sniffs the format from the extension -- so pass it through to whichever
    // player we use rather than assuming mp3.
    const ps = duckingEnabled() ? duckingPlayerPS(ext) : audioPlayerPS(ext);
    return { cmd: POWERSHELL, args: ["-NoProfile", "-Command", ps] };
  }
  // ffplay sniffs the container from the stream itself; the extension is moot.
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
    // The player can exit before we finish writing -- barge-in kills it outright,
    // and a PowerShell startup failure closes the pipe immediately. Without a
    // handler the resulting EPIPE is an unhandled 'error' event, which takes the
    // whole server down: one failed clip would end the voice for the session.
    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") {
        process.stderr.write(`[talkback] player stdin: ${err.message}\n`);
      }
      done(); // the clip is lost either way; don't leave the queue stalled
    });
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

type VoiceboxErrorCode = "unreachable" | "no_profile" | "http_error" | "network";

class VoiceboxError extends Error {
  code: VoiceboxErrorCode;
  constructor(message: string, code: VoiceboxErrorCode) {
    super(message);
    this.code = code;
  }
}

// The app not running (unreachable) or having no profiles means every line
// would fail the same way — drop to SAPI for the session. A bad HTTP response
// might be one flaky generation, so only fall back for that line.
function isFatalVoiceboxError(err: unknown): boolean {
  return (
    err instanceof VoiceboxError && (err.code === "unreachable" || err.code === "no_profile")
  );
}

function voiceboxFallbackNotice(err: unknown): string {
  const code = err instanceof VoiceboxError ? err.code : "network";
  if (code === "no_profile")
    return "VoiceBox has no voice profiles yet, so I'm using the local voice. Create a profile in the VoiceBox app to switch back.";
  if (code === "unreachable")
    return "I can't reach the VoiceBox app, so I'm switching to the local voice.";
  return "VoiceBox hit a snag, switching to the local voice.";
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

// VoiceBox generates to a local file, then serves it: POST /generate returns a
// generation id, GET /audio/{id} returns the bytes. Generation is local model
// inference — expect a second or three per line, not ElevenLabs-fast.
//
// The time limit covers every request and body read, not just the gaps between
// polls: the queue is serial, so one hung request would silence every line
// behind it. (AbortSignal.any would do this, but needs Node 20.3; we support 18.)
async function fetchVoicebox(
  text: string,
  profileId: string | null,
  signal: AbortSignal,
): Promise<{ audio: Buffer; ext: string }> {
  const limit = new AbortController();
  let timedOut = false;
  const onAbort = () => limit.abort();
  if (signal.aborted) limit.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    limit.abort();
  }, VOICEBOX_TIMEOUT_MS);
  try {
    return await generateVoicebox(text, profileId, limit.signal);
  } catch (err) {
    if (timedOut && !signal.aborted) {
      throw new VoiceboxError(
        `generation timed out after ${Math.round(VOICEBOX_TIMEOUT_MS / 1000)}s ` +
          `(first run loads the model, which can take minutes)`,
        "http_error", // one line only: a slow model load shouldn't end the session's voice
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function generateVoicebox(
  text: string,
  profileId: string | null,
  signal: AbortSignal,
): Promise<{ audio: Buffer; ext: string }> {
  if (!profileId) {
    // No profile was picked, either because there are none or because the app is down.
    try {
      await listVoiceboxVoices();
    } catch (err) {
      throw new VoiceboxError(
        `can't list VoiceBox profiles at ${VOICEBOX_URL}: ${(err as Error).message}`,
        "unreachable",
      );
    }
    throw new VoiceboxError("no voice profile — create one in the VoiceBox app", "no_profile");
  }
  const call = async (input: string, init?: RequestInit): Promise<Response> => {
    try {
      return await fetch(`${VOICEBOX_URL}${input}`, { ...init, signal });
    } catch (err) {
      if ((err as Error)?.name === "AbortError") throw err;
      throw new VoiceboxError(
        `can't reach VoiceBox at ${VOICEBOX_URL}: ${(err as Error).message}`,
        "unreachable",
      );
    }
  };
  // A preset profile only accepts its own engine, so learn the profile's type
  // (and language) before choosing. Cheap localhost call, and only when we haven't seen it.
  if (!voiceboxProfileEngine.has(profileId)) {
    try {
      await listVoiceboxVoices();
    } catch {
      /* listing failed -- fall through and use the default engine */
    }
  }
  const engineForProfile = voiceboxEngineFor(profileId);
  const language = voiceboxProfileLanguage.get(profileId);

  const gen = await call("/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      profile_id: profileId,
      text,
      // Omitted entirely when blank, so the profile's own default applies.
      ...(engineForProfile ? { engine: engineForProfile } : {}),
      ...(language ? { language } : {}),
    }),
  });
  if (!gen.ok) {
    const body = await gen.text().catch(() => "");
    throw new VoiceboxError(`generate: HTTP ${gen.status} ${body.slice(0, 160)}`, "http_error");
  }
  const { id } = (await gen.json()) as { id: string };

  // /generate is ASYNCHRONOUS: it returns immediately with status "generating"
  // and an empty audio_path, and /audio/{id} 500s until the clip exists. Model
  // inference takes seconds; the very first call after launch also has to load
  // ~4GB of weights onto the GPU, which is far slower. So poll rather than
  // assuming the audio is ready; the caller's time limit ends the loop.
  for (;;) {
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    const res = await call(`/audio/${id}`);
    if (res.ok) {
      const type = res.headers.get("content-type") ?? "";
      const ext = type.includes("mpeg") || type.includes("mp3") ? "mp3" : "wav";
      return { audio: Buffer.from(await res.arrayBuffer()), ext };
    }
    // Anything other than "not ready yet" is a real failure worth surfacing.
    if (res.status !== 404 && res.status !== 500) {
      throw new VoiceboxError(`audio: HTTP ${res.status}`, "http_error");
    }
    // The 500 looks the same whether the clip is pending or has failed; history tells them apart.
    const info = await call(`/history/${id}`);
    if (info.ok) {
      const { status, error } = (await info.json()) as { status?: string; error?: string | null };
      if (status === "failed") {
        throw new VoiceboxError(`generation failed: ${error ?? "no reason given"}`, "http_error");
      }
    }
    await new Promise((r) => setTimeout(r, VOICEBOX_POLL_MS));
  }
}

/** Probe the VoiceBox app. Used by setup diagnostics, never during playback. */
export async function voiceboxHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${VOICEBOX_URL}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok
      ? { ok: true, detail: `VoiceBox reachable at ${VOICEBOX_URL}` }
      : { ok: false, detail: `VoiceBox at ${VOICEBOX_URL} answered HTTP ${res.status}` };
  } catch {
    return {
      ok: false,
      detail: `VoiceBox not reachable at ${VOICEBOX_URL} — is the app running? (set TALKBACK_VOICEBOX_URL if it lives elsewhere, e.g. the Windows host IP from WSL)`,
    };
  }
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

// Why the session moved to the built-in voice for lack of an audio player, for
// check_setup: by then the active engine is "sapi" and looks fine.
let playerFallbackReason: string | null = null;
let playerFallbackReported = false;
let playerNotice: string | null = null; // spoken before the next line, until heard once

export function playerFallback(): string | null {
  return playerFallbackReason;
}

/** The same reason, but only once per switch, for the speak result. */
export function newPlayerFallback(): string | null {
  if (playerFallbackReported) return null;
  playerFallbackReported = playerFallbackReason !== null;
  return playerFallbackReason;
}

/** Without a player for the engine's audio, move the session to the built-in voice if that can play. */
function switchIfPlayerMissing(): void {
  if (engine === "sapi") return;
  const player = checkDependencies();
  if (player.found || !checkDependencies("sapi").found) return;
  playerFallbackReason =
    `${engine} needs "${player.backend}", which isn't installed, so the built-in voice is used.` +
    (player.install ? ` To fix: ${player.install}, then switch back with set_engine.` : "");
  playerFallbackReported = false;
  process.stderr.write(`[talkback] ${playerFallbackReason}\n`);
  engine = "sapi";
  initPromise = null; // pick/restore the built-in voice
  for (const item of queue) item.voice = undefined; // ids of the other engine
  playerNotice = `Heads up, the audio player ${player.backend} isn't installed, so I'm using the built-in voice.`;
}

async function pump(): Promise<void> {
  if (playing) return;
  playing = true;
  while (queue.length > 0) {
    // Per line, not once per drain: set_engine can switch engines while an earlier
    // line is still playing, and the new engine needs its voice before it speaks.
    // Repeat if the engine was switched during the wait, or the line would go to the
    // new engine with no voice picked.
    let ready: Promise<void>;
    do {
      switchIfPlayerMissing();
      ready = ensureInitialized();
      await ready;
    } while (ready !== initPromise);
    if (queue.length === 0) break; // cleared (barge-in) while we waited
    const notice = playerNotice;
    const item: { text: string; voice?: string } = notice ? { text: notice } : queue.shift()!;
    const abort = new AbortController();
    currentAbort = abort;
    try {
      if (engine === "elevenlabs" || engine === "voicebox") {
        const remote = engine; // pinned: `engine` may flip to sapi on a fatal error below
        let audio: Buffer | null = null;
        let ext = "mp3";
        try {
          if (remote === "elevenlabs") {
            audio = await fetchEleven(item.text, item.voice || elevenVoiceId, abort.signal);
          } else {
            const clip = await fetchVoicebox(
              item.text,
              item.voice || voiceboxProfileId,
              abort.signal,
            );
            audio = clip.audio;
            ext = clip.ext;
          }
        } catch (err) {
          if (abort.signal.aborted) continue;
          const fatal =
            remote === "elevenlabs" ? isFatalElevenError(err) : isFatalVoiceboxError(err);
          process.stderr.write(
            `[talkback] ${remote} failed (${(err as Error).message})` +
              (fatal ? " — auto-switching to SAPI for the session\n" : "; SAPI for this line\n"),
          );
          if (fatal) {
            engine = "sapi"; // stay on SAPI; stop retrying the dead backend
            const notice =
              remote === "elevenlabs" ? fallbackNotice(err) : voiceboxFallbackNotice(err);
            await playLocked(sapiSpec(null), Buffer.from(notice, "utf8"), abort);
          }
        }
        if (abort.signal.aborted) continue;
        if (audio) {
          await playLocked(audioPlayerSpec(ext), audio, abort);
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
      if (notice && !abort.signal.aborted) playerNotice = null; // else it was cut off: say it again
      currentChild = null;
      currentAbort = null;
    }
  }
  playing = false;
}

export interface SpeakOptions {
  interrupt?: boolean;
  voice?: string; // SAPI voice name, or resolved ElevenLabs voice_id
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
  if (e !== "sapi" && e !== "elevenlabs" && e !== "voicebox") return false;
  engine = e;
  playerFallbackReason = null;
  playerNotice = null;
  depCache.delete(e); // its player may have been installed since the last check
  initPromise = null; // re-run voice pick/restore for the new engine on next speak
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
    signal: AbortSignal.timeout(5000), // pump() waits on this, so a hang would silence every line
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

// No cache: profiles are created/renamed live in the VoiceBox app, and the
// listing is a cheap localhost call.
/**
 * Gender of a preset voice, read from its id. VoiceBox reports no gender on a
 * profile, but preset voice ids encode it: "<language><gender>_<name>", e.g.
 * af_bella (American female), bm_george (British male), jf_alpha (Japanese
 * female). Verified against all 50 of Kokoro's presets -- the second character
 * is "f" or "m" with no exceptions. Undefined for anything not matching, so an
 * unfamiliar naming scheme degrades to "gender unknown" rather than a wrong guess.
 */
function genderFromPresetVoiceId(voiceId: string | null | undefined): string | undefined {
  const m = /^[a-z]([fm])_/.exec(voiceId ?? "");
  if (!m) return undefined;
  return m[1] === "f" ? "female" : "male";
}

async function listVoiceboxVoices(): Promise<Voice[]> {
  const res = await fetch(`${VOICEBOX_URL}/profiles`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as Array<{
    id: string;
    name: string;
    language?: string;
    voice_type?: string;
    preset_engine?: string | null;
    preset_voice_id?: string | null;
  }>;
  for (const p of data) {
    // A preset profile is locked to the engine that owns its voice; a cloned one
    // can be generated by any cloning-capable model. Remembered so we don't send
    // an engine the profile will reject -- see voiceboxEngineFor().
    voiceboxProfileEngine.set(p.id, p.voice_type === "preset" ? p.preset_engine ?? null : null);
    if (p.language) voiceboxProfileLanguage.set(p.id, p.language);
  }
  return data.map((p) => ({
    name: p.name,
    id: p.id,
    culture: p.language,
    // Only presets expose a gender; a cloned voice sounds like whoever it cloned,
    // which VoiceBox doesn't record, so it stays undefined.
    gender: genderFromPresetVoiceId(p.preset_voice_id),
  }));
}

/** Enumerate voices for the active engine. */
export async function listVoices(): Promise<Voice[]> {
  try {
    if (engine === "elevenlabs") return await listElevenVoices();
    if (engine === "voicebox") return await listVoiceboxVoices();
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
  return engine === "sapi" ? match.name : match.id ?? null;
}

function applyVoice(v: Voice): void {
  if (engine === "elevenlabs") {
    if (!v.id) return;
    elevenVoiceId = v.id;
    saveRepoVoice("elevenlabs", v.id);
  } else if (engine === "voicebox") {
    if (!v.id) return;
    voiceboxProfileId = v.id;
    saveRepoVoice("voicebox", v.id);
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
  if (engine === "voicebox") return voiceboxProfileId;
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
  const voiceboxById = new Map<string, Voice>();
  const sapiByName = new Map<string, Voice>();
  try {
    if (hasElevenKey()) for (const v of await listElevenVoices()) if (v.id) elevenById.set(v.id, v);
  } catch {
    /* eleven list unavailable — fall back to raw ids */
  }
  try {
    for (const v of await listVoiceboxVoices()) if (v.id) voiceboxById.set(v.id, v);
  } catch {
    /* voicebox app not running — fall back to raw ids */
  }
  try {
    for (const v of await listSapiVoices()) sapiByName.set(v.name, v);
  } catch {
    /* sapi list unavailable */
  }
  const rows: RepoVoiceEntry[] = [];
  for (const [key, token] of Object.entries(state)) {
    const sep = key.indexOf(":");
    const eng = key.slice(0, sep) as Engine;
    const repo = key.slice(sep + 1);
    const resolved =
      eng === "elevenlabs"
        ? elevenById.get(token)
        : eng === "voicebox"
          ? voiceboxById.get(token)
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
  if (engine === "voicebox") {
    const model = VOICEBOX_ENGINE || "profile default";
    return `voicebox (url=${VOICEBOX_URL}, model=${model}, profile=${voiceboxProfileId ?? "none yet — auto-picks from the app's profiles"})`;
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
      note: "PowerShell (built into Windows) drives both SAPI speech and ElevenLabs playback — no extra install.",
    };
  }
  if (PLATFORM === "macos") {
    return forEngine !== "sapi"
      ? {
          cmd: "ffplay",
          install: "brew install ffmpeg",
          note: "ElevenLabs/VoiceBox audio playback uses ffplay (part of ffmpeg).",
        }
      : { cmd: "say", install: null, note: "Local speech uses the built-in macOS 'say' command." };
  }
  if (PLATFORM === "linux") {
    return forEngine !== "sapi"
      ? {
          cmd: "ffplay",
          install: "sudo apt install ffmpeg",
          note: "ElevenLabs/VoiceBox audio playback uses ffplay (part of ffmpeg).",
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
  const effect =
    forEngine !== "sapi" && checkDependencies("sapi").found
      ? "so the built-in voice is used instead"
      : "so speech can't play";
  return `Audio backend "${s.backend}" wasn't found on this ${s.platform} system, ${effect}.${how}`;
}
