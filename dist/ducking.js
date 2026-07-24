import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// ---- media ducking -----------------------------------------------------------
// While talkback speaks, other apps playing audio (iTunes, Pandora, Spotify, a
// browser tab) drown out the voice. On Windows/WSL we lower just those apps for
// the duration of a line, then put them back exactly where they were.
//
// Windows exposes per-application audio through WASAPI: every app that opens the
// default render device gets a "session" carrying its own volume
// (ISimpleAudioVolume) and a live peak meter (IAudioMeterInformation). That lets
// us attenuate the music without touching system volume or our own playback.
//
// macOS/Linux: no-op. macOS has no public per-app ducking API, and matching the
// Windows behavior there would mean either ducking system volume (which also
// quiets our own voice) or an app-specific AppleScript allowlist that misses
// browser audio entirely. Rather than ship something that half-works, those
// platforms speak over the music as before.
// The platform is detected in tts.ts and injected here at load, rather than
// imported: ducking.ts must not import from tts.ts, because tts.ts imports this
// module, and the resulting cycle leaves PLATFORM uninitialized at eval time.
// Where the pre-duck volumes are recorded. PowerShell writes it, and both the
// normal restore and the crash sweep read it, so an interrupted line can put
// every app back to the exact level the user had -- not a guessed 100%.
// Declared before initDucking() because tts.ts calls that at module load, and a
// const referenced above its declaration would throw at runtime (TDZ) without
// tsc flagging it.
const STATE_DIR = process.env.TALKBACK_STATE_DIR || join(homedir(), ".claude-talkback");
// One journal per process, not one shared file. Every Claude Code window runs
// its own talkback, so a single fixed path lets a starting instance restore and
// delete a *live* journal belonging to an instance that is still speaking --
// and if that instance is then killed, its own recovery data is already gone and
// the user's music stays quiet permanently. Naming the file after the owning
// PID means an instance only ever reclaims journals whose owner is dead.
const STATE_FILE = join(STATE_DIR, `ducked-${process.pid}.json`);
/** Escape for embedding in a single-quoted PowerShell string. */
const psQuote = (s) => s.replace(/'/g, "''");
/**
 * The path as PowerShell must address it. Under WSL that's a \\wsl.localhost
 * UNC path, so the Windows-side script can reach the Linux filesystem.
 */
function resolveWinPath(p, platform) {
    if (platform !== "wsl")
        return p;
    try {
        const r = spawnSync("wslpath", ["-w", p], { encoding: "utf8" });
        if (r.status === 0 && r.stdout.trim())
            return r.stdout.trim();
    }
    catch {
        /* wslpath missing -- fall through */
    }
    return null; // no usable path; duck still works, just without crash recovery
}
let supported = false;
let stateFileWin = null; // this process's journal, as Windows sees it
let PLATFORM_NAME = ""; // retained so the sweep can translate other journals' paths
/** Called once by tts.ts at startup with the detected platform. */
export function initDucking(platform) {
    supported = platform === "wsl" || platform === "windows";
    PLATFORM_NAME = platform;
    if (!supported)
        return;
    try {
        mkdirSync(STATE_DIR, { recursive: true });
    }
    catch {
        /* dir may already exist, or be unwritable -- resolveWinPath decides */
    }
    stateFileWin = resolveWinPath(STATE_FILE, platform);
}
const DISABLED = process.env.TALKBACK_NO_DUCKING === "1";
/** How far to duck other apps, as a fraction of their current volume. */
const DUCK_LEVEL = (() => {
    const v = parseFloat(process.env.TALKBACK_DUCK_LEVEL ?? "");
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.15;
})();
export const duckingEnabled = () => supported && !DISABLED;
export function duckingInfo() {
    if (DISABLED)
        return "disabled (TALKBACK_NO_DUCKING=1)";
    if (!supported)
        return "unsupported on this platform (Windows/WSL only)";
    return `active — other apps drop to ${Math.round(DUCK_LEVEL * 100)}% while speaking`;
}
// The whole duck→play→restore cycle runs inside ONE PowerShell process, with
// restore in a `finally`. Splitting it into separate duck and restore processes
// would risk leaving the user's music permanently quiet if talkback were killed
// between them — the same fail-safe bias as the audio lock, which would rather
// overlap audio than leave an agent mute.
//
// Sessions are selected by state (1 == AudioSessionStateActive) and confirmed by
// sampling the peak meter: a single GetPeakValue often lands on a silent buffer
// between waveform peaks and reads 0 even mid-song, so we take the max over a
// short window. Our own PID is skipped so we never duck ourselves.
const DUCK_CSHARP = String.raw `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class TalkbackDuck {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    public class MMDeviceEnumerator { }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator {
        int NotImpl1();
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams,
                     [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    }

    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionManager2 {
        int NotImpl1();
        int NotImpl2();
        int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
    }

    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionEnumerator {
        int GetCount(out int SessionCount);
        int GetSession(int SessionCount, out IAudioSessionControl Session);
    }

    [Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl {
        int GetState(out int pRetVal);
    }

    [Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl2 {
        int NotImpl1();
        int GetDisplayName(out IntPtr pRetVal);
        int SetDisplayName(string Value, ref Guid EventContext);
        int GetIconPath(out IntPtr pRetVal);
        int SetIconPath(string Value, ref Guid EventContext);
        int GetGroupingParam(out Guid pRetVal);
        int SetGroupingParam(ref Guid Override, ref Guid EventContext);
        int RegisterAudioSessionNotification(IntPtr NewNotifications);
        int UnregisterAudioSessionNotification(IntPtr NewNotifications);
        int GetSessionIdentifier(out IntPtr pRetVal);
        int GetSessionInstanceIdentifier(out IntPtr pRetVal);
        int GetProcessId(out uint pRetVal);
        int IsSystemSoundsSession();
        int SetDuckingPreference(bool optOut);
    }

    [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ISimpleAudioVolume {
        int SetMasterVolume(float fLevel, ref Guid EventContext);
        int GetMasterVolume(out float pfLevel);
        int SetMute(bool bMute, ref Guid EventContext);
        int GetMute(out bool pbMute);
    }

    [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioMeterInformation {
        int GetPeakValue(out float pfPeak);
    }

    class Ducked {
        public ISimpleAudioVolume Volume;
        public float Original;
        public string Name;
        public uint Pid;
    }

    // Sessions actively emitting audio, excluding our own playback PIDs.
    static List<Ducked> FindActive(int sampleMs, HashSet<uint> skipPids) {
        var result = new List<Ducked>();
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
        IMMDevice device;
        if (enumerator.GetDefaultAudioEndpoint(0, 0, out device) != 0) return result;

        Guid iid = typeof(IAudioSessionManager2).GUID;
        object o;
        if (device.Activate(ref iid, 1, IntPtr.Zero, out o) != 0) return result;
        var mgr = (IAudioSessionManager2)o;

        IAudioSessionEnumerator sessions;
        if (mgr.GetSessionEnumerator(out sessions) != 0) return result;
        int count;
        if (sessions.GetCount(out count) != 0) return result;

        var candidates = new List<IAudioSessionControl>();
        var meters = new List<IAudioMeterInformation>();
        var names = new List<string>();
        var pids = new List<uint>();

        for (int i = 0; i < count; i++) {
            IAudioSessionControl ctl;
            if (sessions.GetSession(i, out ctl) != 0) continue;

            int state;
            // 1 == AudioSessionStateActive. Inactive/expired sessions are apps
            // holding the device open while silent -- leave them alone.
            if (ctl.GetState(out state) != 0 || state != 1) continue;

            uint pid = 0;
            var ctl2 = ctl as IAudioSessionControl2;
            if (ctl2 != null) ctl2.GetProcessId(out pid);

            // The system-sounds session reports pid 0. (IsSystemSoundsSession()
            // is documented to return S_OK/S_FALSE but returns S_OK for ordinary
            // apps on at least some systems, so pid is the reliable signal.)
            // Skipping it keeps notification beeps out of the duck set.
            if (pid == 0) continue;
            if (skipPids.Contains(pid)) continue;

            var meter = ctl as IAudioMeterInformation;
            if (meter == null) continue;

            string name = "?";
            try { if (pid > 0) name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; }
            catch { name = "(exited)"; }

            candidates.Add(ctl);
            meters.Add(meter);
            names.Add(name);
            pids.Add(pid);
        }

        if (candidates.Count == 0) return result;

        // Confirm real output by sampling: one read can catch a silent buffer.
        var peaks = new float[candidates.Count];
        int iterations = Math.Max(1, sampleMs / 50);
        for (int n = 0; n < iterations; n++) {
            for (int i = 0; i < candidates.Count; i++) {
                float p;
                if (meters[i].GetPeakValue(out p) == 0 && p > peaks[i]) peaks[i] = p;
            }
            if (n < iterations - 1) Thread.Sleep(50);
        }

        for (int i = 0; i < candidates.Count; i++) {
            if (peaks[i] <= 0.0001f) continue;
            var vol = candidates[i] as ISimpleAudioVolume;
            if (vol == null) continue;
            float cur;
            if (vol.GetMasterVolume(out cur) != 0) continue;
            result.Add(new Ducked { Volume = vol, Original = cur, Name = names[i], Pid = pids[i] });
        }
        return result;
    }

    // Path the pre-duck volumes are journalled to; empty disables journalling.
    static string StatePath = "";
    public static void SetStatePath(string p) { StatePath = p; }

    // Record what we're about to change BEFORE changing it, so a hard kill can
    // still be undone exactly. Written as "pid name volume" lines -- deliberately
    // trivial to parse, since a half-written file must never wedge recovery.
    // The name guards against PID recycling: after a reboot a stale journal could
    // otherwise match an unrelated app's session and set it to a level it never
    // had. Process names cannot contain a space, so splitting stays unambiguous.
    static void WriteJournal(List<Ducked> ducked) {
        if (StatePath.Length == 0 || ducked.Count == 0) return;
        try {
            var sb = new System.Text.StringBuilder();
            foreach (var d in ducked) {
                sb.AppendLine(d.Pid + " " + d.Name.Replace(' ', '_') + " " + d.Original.ToString("R"));
            }
            System.IO.File.WriteAllText(StatePath, sb.ToString());
        } catch (Exception e) {
            // Journalling is best-effort: without it we lose exact crash
            // recovery, but ducking itself still works.
            Console.Error.WriteLine("[talkback] duck journal failed: " + e.Message);
        }
    }

    static void ClearJournal() {
        if (StatePath.Length == 0) return;
        try { System.IO.File.Delete(StatePath); }
        catch { /* already gone, or unwritable -- sweep tolerates a stale file */ }
    }

    // Split duck/restore, for callers that do their own playback (SAPI speech).
    // The caller MUST pair these in a try/finally so volumes always come back.
    public static object DuckOnly(float level, int sampleMs, string skipPidList) {
        var skip = new HashSet<uint>();
        foreach (var s in skipPidList.Split(',')) {
            uint p;
            if (uint.TryParse(s.Trim(), out p)) skip.Add(p);
        }
        List<Ducked> ducked = new List<Ducked>();
        try {
            ducked = FindActive(sampleMs, skip);
            WriteJournal(ducked);
            Guid ctx = Guid.Empty;
            foreach (var d in ducked) {
                d.Volume.SetMasterVolume(d.Original * level, ref ctx);
                Console.Error.WriteLine("[talkback] ducked " + d.Name + " (was " + d.Original.ToString("F3") + ")");
            }
        } catch (Exception e) {
            Console.Error.WriteLine("[talkback] duck failed: " + e.Message);
        }
        return ducked;
    }

    public static void Restore(object handle) {
        var ducked = handle as List<Ducked>;
        if (ducked == null) return;
        Guid ctx = Guid.Empty;
        foreach (var d in ducked) {
            try { d.Volume.SetMasterVolume(d.Original, ref ctx); }
            catch { /* session died while we spoke; nothing to restore */ }
        }
        ClearJournal(); // clean exit -- nothing left for the sweep to undo
    }

    public static void Run(float level, int sampleMs, string skipPidList) {
        // Ducking is a nicety -- DuckOnly swallows its own errors so a failure
        // here never stops the voice from playing.
        object ducked = DuckOnly(level, sampleMs, skipPidList);
        try {
            PlayStdin();
        } finally {
            Restore(ducked);
        }
    }

    // Spool stdin to a temp file and play it, blocking for the clip's natural
    // duration. MediaPlayer sniffs format from the extension, so it's passed in.
    static string PlayExt = "mp3";
    public static void SetExt(string ext) { PlayExt = ext; }

    static void PlayStdin() {
        string clip = System.IO.Path.GetTempFileName() + "." + PlayExt;
        try {
            using (var fs = System.IO.File.Create(clip)) {
                Console.OpenStandardInput().CopyTo(fs);
            }
            var pl = new System.Windows.Media.MediaPlayer();
            pl.Open(new Uri(clip));
            int n = 0;
            while (!pl.NaturalDuration.HasTimeSpan && n < 150) { Thread.Sleep(20); n++; }
            int ms = pl.NaturalDuration.HasTimeSpan
                ? (int)pl.NaturalDuration.TimeSpan.TotalMilliseconds
                : 6000;
            pl.Play();
            Thread.Sleep(ms + 500);
            pl.Stop();
            pl.Close();
        } finally {
            try { System.IO.File.Delete(clip); } catch { /* temp file already gone */ }
        }
    }
}
`;
/**
 * PowerShell that ducks active media, plays the audio arriving on stdin, then
 * restores volumes. Mirrors the plain player's contract: reads bytes from stdin,
 * blocks for the clip, and stops immediately when the process is killed.
 */
export function duckingPlayerPS(ext) {
    return [
        "$ErrorActionPreference='Stop'",
        "Add-Type -AssemblyName PresentationCore",
        `Add-Type -TypeDefinition @'\n${DUCK_CSHARP}\n'@ -Language CSharp -ReferencedAssemblies PresentationCore,WindowsBase,System.Xaml`,
        `[TalkbackDuck]::SetExt('${ext}')`,
        `[TalkbackDuck]::SetStatePath('${stateFileWin ? psQuote(stateFileWin) : ""}')`,
        // $PID is this PowerShell process, which is also what plays the clip --
        // skip it so our own voice isn't ducked.
        `[TalkbackDuck]::Run(${DUCK_LEVEL}, 200, [string]$PID)`,
    ].join("; ");
}
// A hard kill (barge-in) never runs the C# `finally`, so a ducked app would be
// stranded quiet forever -- the worst failure this feature can have. Node knows
// exactly when it kills the player, so it fires this sweep afterwards to undo
// any duck left behind. Restoring to 1.0 is safe because ducking only ever
// touches sessions it first observed at full volume (see FindActive), so a
// session left below full while we were speaking is one we lowered.
const SWEEP_CSHARP = String.raw `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class TalkbackUnduck {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    public class MMDeviceEnumerator { }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator {
        int NotImpl1();
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams,
                     [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    }

    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionManager2 {
        int NotImpl1();
        int NotImpl2();
        int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
    }

    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionEnumerator {
        int GetCount(out int SessionCount);
        int GetSession(int SessionCount, out IAudioSessionControl Session);
    }

    [Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl {
        int GetState(out int pRetVal);
    }

    [Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl2 {
        int NotImpl1();
        int GetDisplayName(out IntPtr a);
        int SetDisplayName(string v, ref Guid g);
        int GetIconPath(out IntPtr a);
        int SetIconPath(string v, ref Guid g);
        int GetGroupingParam(out Guid a);
        int SetGroupingParam(ref Guid o, ref Guid g);
        int RegisterAudioSessionNotification(IntPtr n);
        int UnregisterAudioSessionNotification(IntPtr n);
        int GetSessionIdentifier(out IntPtr a);
        int GetSessionInstanceIdentifier(out IntPtr a);
        int GetProcessId(out uint p);
        int IsSystemSoundsSession();
        int SetDuckingPreference(bool o);
    }

    [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ISimpleAudioVolume {
        int SetMasterVolume(float fLevel, ref Guid EventContext);
        int GetMasterVolume(out float pfLevel);
    }

    // Replay the journal a killed duck left behind: each line is "pid volume",
    // the exact level that app had before we touched it. Matching on pid means
    // we only ever restore apps we actually ducked, and we restore them to the
    // user's real setting rather than assuming full volume.
    public static void Sweep(string statePath) {
        string[] lines;
        try {
            if (!System.IO.File.Exists(statePath)) return;
            lines = System.IO.File.ReadAllLines(statePath);
        } catch {
            return; // unreadable journal -- nothing safe to do
        }

        // pid -> (expected process name, level to restore)
        var wanted = new Dictionary<uint, KeyValuePair<string, float>>();
        foreach (var line in lines) {
            var parts = line.Split(' ');
            if (parts.Length != 3) continue;
            uint pid;
            float vol;
            if (uint.TryParse(parts[0], out pid) &&
                float.TryParse(parts[2], System.Globalization.NumberStyles.Float,
                               System.Globalization.CultureInfo.InvariantCulture, out vol)) {
                wanted[pid] = new KeyValuePair<string, float>(parts[1], vol);
            }
        }
        if (wanted.Count == 0) { TryDelete(statePath); return; }

        var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
        IMMDevice dev;
        if (en.GetDefaultAudioEndpoint(0, 0, out dev) != 0) return;
        Guid iid = typeof(IAudioSessionManager2).GUID;
        object o;
        if (dev.Activate(ref iid, 1, IntPtr.Zero, out o) != 0) return;
        IAudioSessionEnumerator ses;
        if (((IAudioSessionManager2)o).GetSessionEnumerator(out ses) != 0) return;
        int n;
        if (ses.GetCount(out n) != 0) return;

        Guid ctx = Guid.Empty;
        for (int i = 0; i < n; i++) {
            IAudioSessionControl c;
            if (ses.GetSession(i, out c) != 0) continue;
            uint pid = 0;
            var c2 = c as IAudioSessionControl2;
            if (c2 != null) c2.GetProcessId(out pid);
            KeyValuePair<string, float> entry;
            if (pid == 0 || !wanted.TryGetValue(pid, out entry)) continue;

            // Confirm the PID still belongs to the app we ducked. Windows recycles
            // PIDs from low numbers after a reboot, so a journal that outlived one
            // could otherwise match a stranger's session.
            string live = "";
            try { live = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.Replace(' ', '_'); }
            catch { continue; } // process is gone; its session is gone with it
            if (!string.Equals(live, entry.Key, StringComparison.OrdinalIgnoreCase)) {
                Console.Error.WriteLine("[talkback] skipping pid=" + pid + ": now " + live + ", journalled as " + entry.Key);
                continue;
            }

            float original = entry.Value;
            var v = c as ISimpleAudioVolume;
            if (v == null) continue;
            float cur;
            if (v.GetMasterVolume(out cur) != 0) continue;
            // Skip anything already back at its original level: the app may have
            // been restored normally, or the user may have since moved it.
            if (Math.Abs(cur - original) < 0.005f) continue;
            v.SetMasterVolume(original, ref ctx);
            Console.Error.WriteLine("[talkback] restored pid=" + pid + " to " + original.ToString("F3"));
        }
        TryDelete(statePath);
    }

    static void TryDelete(string p) {
        try { System.IO.File.Delete(p); } catch { /* best effort */ }
    }
}
`;
// Backstop for a journal whose owner crashed and whose PID was later reused.
// Generously longer than any single spoken line, so it can never fire on a duck
// that is genuinely in progress.
const JOURNAL_STALE_MS = 5 * 60_000;
/** Has this file not been touched for `ms`? False if it can't be stat'd. */
function olderThan(path, ms) {
    try {
        return Date.now() - statSync(path).mtimeMs > ms;
    }
    catch {
        return false; // unreadable -- leave it alone rather than guess
    }
}
/** Is a process still running? Mirrors the audio lock's liveness check. */
function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === "EPERM"; // exists, not ours to signal
    }
}
/**
 * Journals this process may reclaim: its own, plus any whose owning PID is dead.
 * A live *other* instance's journal is left strictly alone -- it is still
 * speaking, and its journal is the only way to undo its duck if it gets killed.
 */
function reclaimableJournals() {
    let names;
    try {
        names = readdirSync(STATE_DIR);
    }
    catch {
        return []; // no state dir yet -- nothing was ever ducked
    }
    const out = [];
    for (const name of names) {
        const m = /^ducked-(\d+)\.json$/.exec(name);
        if (!m)
            continue;
        const owner = Number(m[1]);
        const path = join(STATE_DIR, name);
        // Liveness alone would strand a journal forever if its writer crashed and
        // the OS later recycled its PID onto an unrelated process. A real duck lasts
        // one spoken line -- seconds -- so anything this old is stale by definition,
        // whoever currently holds that PID.
        if (owner !== process.pid && pidAlive(owner) && !olderThan(path, JOURNAL_STALE_MS))
            continue;
        out.push(path);
    }
    return out;
}
/**
 * Undo any duck left behind by a killed player. Fire-and-forget: this runs after
 * barge-in, and must never block the next line from speaking.
 */
export function sweepStrandedDucks(powershell) {
    if (!duckingEnabled())
        return;
    // Nothing reclaimable means nothing was interrupted -- skip the PowerShell
    // spawn entirely, which is the common case on every clean line.
    const journals = reclaimableJournals();
    if (journals.length === 0)
        return;
    const winPaths = [];
    for (const j of journals) {
        const w = resolveWinPath(j, PLATFORM_NAME);
        if (w)
            winPaths.push(`'${psQuote(w)}'`);
    }
    if (winPaths.length === 0)
        return;
    const ps = [
        "$ErrorActionPreference='SilentlyContinue'",
        `Add-Type -TypeDefinition @'\n${SWEEP_CSHARP}\n'@ -Language CSharp`,
        `@(${winPaths.join(",")}) | ForEach-Object { [TalkbackUnduck]::Sweep($_) }`,
    ].join("; ");
    try {
        const child = spawn(powershell, ["-NoProfile", "-Command", ps], {
            stdio: ["ignore", "ignore", "inherit"],
            detached: false,
        });
        child.on("error", () => {
            /* sweep is best-effort; a failure here only means volume stays ducked */
        });
    }
    catch {
        /* spawn refused -- nothing further we can do */
    }
}
/**
 * SAPI speech with ducking: same duck→speak→restore guarantee, but the text is
 * spoken directly rather than played from audio bytes.
 */
export function duckingSapiPS(voice, rate) {
    const select = voice ? `try { $s.SelectVoice('${psQuote(voice)}') } catch {}; ` : "";
    return [
        "$ErrorActionPreference='Stop'",
        `Add-Type -TypeDefinition @'\n${DUCK_CSHARP}\n'@ -Language CSharp -ReferencedAssemblies PresentationCore,WindowsBase,System.Xaml`,
        "Add-Type -AssemblyName System.Speech",
        "$text=[Console]::In.ReadToEnd()",
        `[TalkbackDuck]::SetStatePath('${stateFileWin ? psQuote(stateFileWin) : ""}')`,
        // Speech comes out of THIS PowerShell process, so skip its own PID or we'd
        // duck ourselves along with the music.
        `$d=[TalkbackDuck]::DuckOnly(${DUCK_LEVEL}, 200, [string]$PID)`,
        "try { $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
            select +
            `$s.Rate = ${rate}; $s.Speak($text) } finally { [TalkbackDuck]::Restore($d) }`,
    ].join("; ");
}
