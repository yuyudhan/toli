// The disk keeper's own files and processes (src/fleet/disk.ts): logs/disk.log, its lock state/disk-keep.lock, the
// pause marker state/disk-keep.pause, and the background keeper, which the minute tick leaves all of the keeping to.
// Each is handled so that a full disk never stops the keeper: log lines wait in memory until it has freed something,
// a lock it cannot write is done without, and no failed write throws.
import { spawn as spawnChild } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, resolve } from "node:path";
import { bunCommand } from "../core/bun-argv.ts";
import { loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { recordedProcessRuns } from "../core/pid-lock.ts";
import { isJsonObject, now, pidAlive, writeJsonAtomic } from "../core/util.ts";
import { capacityFor, diskKeepFloor, measureVolume } from "./resources.ts";

export const KEEPER_LOCK = "disk-keep";
/** This checkout's CLI (not paths.toliBin(): TOLI_ROOT may point the data elsewhere, as in tests). */
const TOLI_SCRIPT = resolve(import.meta.dir, "..", "..", "bin", "toli");

/** GB with one decimal, as every keeper line prints sizes. */
export const gb = (value: number): string => `${value.toFixed(1)} GB`;
export const GIB = 1024 ** 3;

export const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Why the keeper deletes nothing right now: a live pause in state/disk-keep.pause; null when none holds it. */
export function pauseHold(): string | null {
    const pause = diskPause();
    return pause === null ? null : `paused by pid ${pause.pid} (state/disk-keep.pause)`;
}

/**
 * Log `line`, why the keeper does not run this time, only when its reason (`key`) changed since the last skip
 * (state/disk-keep.skip), so a minute tick under a long pause or beside a long background keeper writes one line, not
 * one a minute.
 */
export function logSkipOnce(log: DiskLog, key: string, line: string): void {
    let last = "";
    try {
        last = readFileSync(paths.diskKeepSkip(), "utf8");
    } catch {
        // Nothing skipped since the keeper last ran.
    }
    if (last === key) return;
    log.add(line);
    log.open();
    try {
        mkdirSync(dirname(paths.diskKeepSkip()), { recursive: true });
        writeFileSync(paths.diskKeepSkip(), key);
    } catch {
        // A full disk: the reason is logged again next time, which is all this costs.
    }
}

/** The machine's floor on a volume of `totalGB`: capacity.diskKeepGB, capped by diskKeepFloor. */
export function machineFloor(machine: Machine, totalGB: number): { floorGB: number; note?: string } {
    return diskKeepFloor(capacityFor(machine, Math.max(1, cpus().length)).diskKeepGB, totalGB);
}

/** How the keeper lock went: claimed for this pid, held by a live keeper, or not writable (a full disk). */
export type Claim = { kind: "claimed" } | { kind: "held"; pid: number } | { kind: "unwritable"; reason: string };

/**
 * Claim the keeper lock for this pid. A lock file that cannot be written or read (a full disk refuses even a pid) is
 * `unwritable`: the keeper then runs without it, since a second keeper deleting alongside costs nothing but a wasted
 * try, and a keeper that never runs on a full disk costs every build.
 */
export function claimKeeper(): Claim {
    const file = paths.lock(KEEPER_LOCK);
    const pid = String(process.pid);
    /** A write that failed part way leaves an empty or truncated pid of ours behind; it must not look like a holder. */
    const unwritable = (error: unknown): Claim => {
        try {
            if (pid.startsWith(readFileSync(file, "utf8"))) rmSync(file, { force: true });
        } catch {
            // Not a file of ours to remove.
        }
        return { kind: "unwritable", reason: describe(error) };
    };
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, pid, { flag: "wx" });
        return { kind: "claimed" };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return unwritable(error);
    }
    let holder: number;
    try {
        holder = Number(readFileSync(file, "utf8").trim());
    } catch (error) {
        return { kind: "unwritable", reason: describe(error) };
    }
    if (pidAlive(holder)) return { kind: "held", pid: holder };
    try {
        writeFileSync(file, pid);
        return { kind: "claimed" };
    } catch (error) {
        return unwritable(error);
    }
}

/** Drop the keeper lock if this pid holds it. */
export function releaseKeeper(): void {
    const file = paths.lock(KEEPER_LOCK);
    try {
        if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
    } catch {
        // Already gone.
    }
}

/** The live pid in the keeper lock, or null when no keeper runs (no lock, an unreadable one, a dead pid). */
function keeperHolder(): number | null {
    try {
        const holder = Number(readFileSync(paths.lock(KEEPER_LOCK), "utf8").trim());
        return Number.isInteger(holder) && holder > 0 && pidAlive(holder) ? holder : null;
    } catch {
        return null;
    }
}

/** A pause marker older than this (file mtime) no longer pauses, even while its pid lives; a long job re-touches it. */
export const PAUSE_EXPIRY_MS = 2 * 60 * 60_000;

/** The pause marker's pid, reason and mtime, or null when it is missing or unreadable. */
function readPause(): { pid: number; reason: string; mtimeMs: number } | null {
    try {
        const file = paths.diskKeepPause();
        const mtimeMs = statSync(file).mtimeMs;
        const [first = "", ...rest] = readFileSync(file, "utf8").trim().split(/\s+/);
        return { pid: Number(first), reason: rest.join(" "), mtimeMs };
    } catch {
        return null;
    }
}

const expiredPause = (mtimeMs: number): boolean => now().getTime() - mtimeMs > PAUSE_EXPIRY_MS;

/**
 * The pause marker state/disk-keep.pause: its first word is a pid, the rest of the file a free-text reason. Live pid
 * and touched within PAUSE_EXPIRY_MS: the keeper must not delete now. Missing, unreadable, naming a dead pid (stale)
 * or older than that (expired): no pause.
 */
export function diskPause(): { pid: number; reason: string } | null {
    const pause = readPause();
    if (pause === null || expiredPause(pause.mtimeMs) || !pidAlive(pause.pid)) return null;
    return { pid: pause.pid, reason: pause.reason };
}

/**
 * Remove an expired pause marker whose pid is still alive, so its expiry is logged once; returns that pid, or null
 * when there is none. A marker touched again since it was read stays. A dead pid's marker is merely stale: left alone.
 */
export function expirePause(): number | null {
    const pause = readPause();
    if (pause === null || !expiredPause(pause.mtimeMs) || !pidAlive(pause.pid)) return null;
    try {
        if (statSync(paths.diskKeepPause()).mtimeMs !== pause.mtimeMs) return null;
        rmSync(paths.diskKeepPause(), { force: true });
    } catch {
        // Gone meanwhile, or not removable (a full disk keeps the file): diskPause ignores it either way.
    }
    return pause.pid;
}

/**
 * How long a build folder the keeper deleted (steps 1 and 2) is left alone once it grows back, while free disk is over
 * the emergency level: a folder a build refills within a minute frees next to nothing, and deleting it again every
 * minute only costs that build its cache (T2122: one 0.6 GB target deleted 71 times a day, free disk just under the
 * floor all along).
 */
export const REDELETE_AFTER_MS = 6 * 60 * 60_000;

/**
 * One keeper run's view of state/disk-keep.deleted.json (path -> ms): the build folders of steps 1 and 2 it deleted
 * within REDELETE_AFTER_MS. A missing, unreadable or unwritable file holds nothing back: disk never stops the keeper.
 */
export class RecentDeletions {
    private readonly recent = RecentDeletions.read();
    private readonly deleted: string[] = [];
    private readonly waiting: (() => void)[] = [];

    private static read(): Map<string, number> {
        let saved: unknown;
        try {
            saved = JSON.parse(readFileSync(paths.diskKeepDeleted(), "utf8"));
        } catch {
            return new Map(); // None recorded yet, or a file a full disk cut short: no folder is held back.
        }
        if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return new Map();
        const since = now().getTime() - REDELETE_AFTER_MS;
        const recent = new Map<string, number>();
        for (const [path, ms] of Object.entries(saved)) if (typeof ms === "number" && ms > since) recent.set(path, ms);
        return recent;
    }

    /**
     * Why `path`, deleted lately and back since, stays for now; null when it may go (free disk is read only then).
     * A folder left alone gets `later` (its deletion under the emergency rule) through `underEmergency`.
     */
    regrown(path: string, freeGB: () => number, emergencyGB: number, later: () => void): string | null {
        const at = this.recent.get(path);
        if (at === undefined || freeGB() < emergencyGB) return null;
        this.waiting.push(later);
        const minutes = Math.floor((now().getTime() - at) / 60_000);
        return `the keeper deleted it ${minutes} min ago and it grew back; left alone for ${REDELETE_AFTER_MS / 3_600_000} h while free disk is over the emergency level ${gb(emergencyGB)}`;
    }

    /**
     * Free disk fell under the emergency level after a folder was left alone: delete each such folder like any idle
     * one, until free disk is over that level again. A folder left alone never counts as one in use (disk-hold.ts).
     */
    underEmergency(over: () => boolean): void {
        for (const later of this.waiting.splice(0)) if (!over()) later();
    }

    /** Pass a deletion's refusal through, noting `path` as deleted when there is none and it was no dry run. */
    note(path: string, dryRun: boolean, refusal: string | null): string | null {
        if (refusal === null && !dryRun) this.deleted.push(path);
        return refusal;
    }

    /** Write this run's deletions, dropping expired ones: null when written or none, else the line for the log. */
    save(): string | null {
        if (this.deleted.length === 0) return null;
        const at = now().getTime();
        for (const path of this.deleted) this.recent.set(path, at);
        try {
            writeJsonAtomic(paths.diskKeepDeleted(), Object.fromEntries(this.recent));
            return null;
        } catch (error) {
            return `cannot write ${paths.diskKeepDeleted()} (${describe(error)}): a folder that grows back may go again`;
        }
    }
}

/**
 * logs/disk.log for one keeper run. Until `open()` (the keeper has freed something, or will free nothing: a dry run, a
 * skip) lines wait in memory, since on a full disk the very first write would fail. A failed write keeps its lines for
 * the next try and never stops the keeper.
 */
export class DiskLog {
    private readonly pending: string[] = [];
    private live = false;

    constructor(private readonly dryRun: boolean) {}

    /** Write every line at once from now on. */
    open(): void {
        this.live = true;
        this.flush();
    }

    add(line: string): void {
        this.pending.push(`${now().toISOString()} ${this.dryRun ? "[dry run] " : ""}${line}\n`);
        if (this.live) this.flush();
    }

    /** Write the waiting lines: null once written, else why they could not be (they stay waiting). */
    flush(): string | null {
        if (this.pending.length === 0) return null;
        try {
            mkdirSync(paths.logsDir(), { recursive: true });
            appendFileSync(paths.diskLog(), this.pending.join(""));
            this.pending.length = 0;
            return null;
        } catch (error) {
            return `${this.pending.length} lines not written to logs/disk.log: ${describe(error)}`;
        }
    }
}

/**
 * Start `bin/toli disk <args>` detached (its lines reach logs/disk.log): the background keeper, or the low-disk alert
 * (src/fleet/disk-alert.ts). Bun's transpiler cache is off for it, as `bin/toli disk` does: the disk may still be full.
 * Returns the child's pid (undefined when the spawn reported none).
 */
export function startDetachedDisk(args: string[]): number | undefined {
    let log: number | "ignore" = "ignore";
    try {
        mkdirSync(paths.logsDir(), { recursive: true });
        log = openSync(paths.diskLog(), "a");
    } catch {
        // A full disk: the keeper's own lines still reach logs/disk.log once it has freed something.
    }
    try {
        const child = spawnChild(...bunCommand([TOLI_SCRIPT, "disk", ...args]), {
            cwd: paths.root(),
            detached: true,
            stdio: ["ignore", "ignore", log],
            env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        });
        child.unref();
        return child.pid;
    } finally {
        if (log !== "ignore") closeSync(log);
    }
}

/**
 * How long a background keeper may run before the tick kills it and starts another. Its lock alone cannot stop a pile
 * up: a keeper stuck after releasing it (a macOS privacy prompt in its last step) looked gone, so every tick under the
 * floor started one more (T2170).
 */
export const BACKGROUND_KEEP_LIMIT_MS = 60 * 60_000;

/**
 * The background keeper recorded in state/disk-keep.background.json while it still runs: its pid and how long ago it
 * started (by `now()`). Null when there is none: no record, an unreadable one, a dead pid, or a pid ps cannot show to
 * be that same `toli disk keep` (a reuse after it ended), which toli never kills.
 */
function backgroundKeeper(): { pid: number; ageMs: number } | null {
    const file = paths.diskKeepBackground();
    let record: unknown;
    try {
        record = JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
    if (!isJsonObject(record)) return null;
    const { pid, startedAt } = record;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof startedAt !== "string") return null;
    const startedMs = Date.parse(startedAt);
    if (Number.isNaN(startedMs) || !recordedProcessRuns(pid, file, /toli.* disk keep/)) return null;
    return { pid, ageMs: now().getTime() - startedMs };
}

/**
 * The minute tick's keeper: it only reads free disk (one `df`) and, under the floor, starts the background keeper
 * (`disk keep --background`, which skips the stray-build scan), which runs every tier (the last resort included) with
 * the usual rules. The tick never waits on a deletion, which on an I/O-starved disk can take an hour. Nothing starts
 * while a keeper runs (its lock, or the background keeper the tick recorded) or a pause holds it; a recorded keeper
 * running past BACKGROUND_KEEP_LIMIT_MS is killed first. When free disk cannot be read the background keeper starts
 * anyway (it falls back to sweeping). A dry run kills and starts nothing. Never throws.
 */
export function keepDiskDetached(dryRun: boolean): string | null {
    const running = backgroundKeeper();
    if (running !== null && running.ageMs < BACKGROUND_KEEP_LIMIT_MS) return null;
    let killed: string | null = null;
    if (running !== null) {
        const what = `background keeper pid ${running.pid}, running ${Math.round(running.ageMs / 60_000)} min (limit ${BACKGROUND_KEEP_LIMIT_MS / 60_000} min)`;
        if (dryRun) killed = `disk keeper: would kill ${what}`;
        else {
            try {
                process.kill(running.pid, "SIGKILL");
                killed = `disk keeper: killed ${what}`;
            } catch (error) {
                killed = `disk keeper: could not kill ${what}: ${describe(error)}`;
            }
        }
    }
    const lead = killed === null ? "" : `${killed}; `;
    let why: string;
    try {
        const volume = measureVolume(paths.root());
        if (typeof volume === "string") why = `cannot read free disk (${volume})`;
        else {
            const { floorGB } = machineFloor(loadMachine(), volume.totalGB);
            // The keeper just killed may still read as alive for a moment, and holds its lock no longer.
            const holder = keeperHolder();
            const held = holder !== null && holder !== running?.pid;
            if (volume.freeGB >= floorGB || held || diskPause() !== null) return killed;
            why = `free ${gb(volume.freeGB)} < floor ${gb(floorGB)}`;
        }
    } catch (error) {
        why = describe(error);
    }
    if (dryRun) return `${lead}disk keeper: ${why}: would start in the background (dry run)`;
    let pid: number | undefined;
    try {
        pid = startDetachedDisk(["keep", "--background"]);
    } catch (error) {
        return `${lead}disk keeper: ${why}; background keeper not started: ${describe(error)}`;
    }
    if (pid !== undefined) {
        try {
            writeJsonAtomic(paths.diskKeepBackground(), { pid, startedAt: now().toISOString() });
        } catch {
            // A full disk: the keeper lock still holds the next tick off while this keeper works.
        }
    }
    return `${lead}disk keeper: ${why}: started in the background, so the tick does not wait on it (logs/disk.log)`;
}
