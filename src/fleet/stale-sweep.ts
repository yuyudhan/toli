// Sweep stale artifacts out of a cargo target nothing uses: the keeper's fallback when it fails (fallbackSweep), which
// needs nothing but deletions, so it works on a full disk. Cargo rebuilds any artifact it finds missing, so the sweep
// deletes every entry directly inside `<profile>/{deps,build,.fingerprint,incremental}` that nothing used for
// `capacity.diskSweepStaleMinutes` (default 180): no file in it read (atime) or written (mtime) since, none of cargo's
// lock files in it, and no process holding a file in it open, running or mapping it. Use is read from atime only
// where the mount keeps atime current enough for that age (sweep-age.ts); elsewhere from mtime alone. It never
// touches a target in use: it takes cargo's own locks first (whileIdle) and holds them while it deletes. A live build
// links up-to-date artifacts it has not rewritten for hours, so a partial delete under it breaks that build.
// The keeper's trim of a held checkout's target between its builds (scope `trim`, T3133) also takes every entry of
// `<profile>/incremental` whatever its age: rustc's incremental caches, which only a build in progress needs. Outside
// `incremental` a trim judges use by atime alone (T4023): a build that finds an artifact up to date reads it without
// rewriting it, so a held target's warm cache has hours-old mtimes. Where atime cannot tell use within the stale age
// (Linux relatime), a trim waits for the age it can (a day); where it never can (noatime, macOS), it takes nothing
// outside `incremental`.
// A target a live build holds is swept by live-sweep.ts instead, of what that build cannot be using (T1041).
import { type Dirent, lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { basename, join } from "node:path";
import { loadMachine } from "../core/config.ts";
import { out, warn } from "../core/util.ts";
import { CARGO_LOCKS, LOCK_DEPTH, whileIdle } from "./cargo-lock.ts";
import {
    type BuildDir,
    buildDirs,
    type Checkout,
    checkoutUse,
    currentHolders,
    heldOpenBelow,
    projectCheckouts,
    softHold,
    within,
} from "./disk-scan.ts";
import { DiskLog, describe, diskPause, GIB, gb } from "./disk-state.ts";
import { DEFAULT_DISK_SWEEP_STALE_MINUTES, diskSweepStaleMinutes } from "./resources.ts";
import { cutoffOf, type SweepScope, sweepAge, timeSource } from "./sweep-age.ts";
import { LIVE_PROBES, type UseProbes } from "./target-use.ts";

/** The folders of a cargo profile dir whose entries cargo rebuilds when they are missing. */
const ARTIFACT_DIRS: Readonly<Record<string, true>> = {
    deps: true,
    build: true,
    ".fingerprint": true,
    incremental: true,
};

/**
 * `<profile>/{deps,build,.fingerprint,incremental}` folders in the target's top levels (where cargo's locks sit). A
 * profile dir is one holding `.fingerprint` or a cargo lock, so `target/doc/<crate named build>` never counts.
 */
export function artifactRoots(target: string): string[] {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
        let entries: Dirent[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        const profile = entries.some((entry) => entry.name === ".fingerprint" || CARGO_LOCKS[entry.name] === true);
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const path = join(dir, entry.name);
            if (profile && ARTIFACT_DIRS[entry.name] === true) found.push(path);
            else if (depth < LOCK_DEPTH) walk(path, depth + 1);
        }
    };
    walk(target, 0);
    return found;
}

/**
 * Bytes an entry would free (blocks of files with no other hard link; cargo links final binaries into the profile
 * dir) when nothing in it was used at or after `cutoffMs` and it holds no cargo lock; null otherwise. Folders count by
 * their mtime only: listing them (this walk included) moves their atime.
 */
export function staleBytes(path: string, atime: boolean, cutoffMs: number): number | null {
    let stat: Stats;
    try {
        stat = lstatSync(path);
    } catch {
        return null;
    }
    const usedMs = atime && stat.isFile() ? Math.max(stat.atimeMs, stat.mtimeMs) : stat.mtimeMs;
    if (usedMs >= cutoffMs) return null;
    if (!stat.isDirectory()) return stat.isFile() && stat.nlink <= 1 ? stat.blocks * 512 : 0;
    let names: string[];
    try {
        names = readdirSync(path);
    } catch {
        return null;
    }
    let bytes = 0;
    for (const name of names) {
        if (CARGO_LOCKS[name] === true) return null;
        const child = staleBytes(join(path, name), atime, cutoffMs);
        if (child === null) return null;
        bytes += child;
    }
    return bytes;
}

export type SweepResult = {
    /** Entries deleted (or, in a dry run, that would be). */
    artifacts: number;
    /** Bytes they free. */
    bytes: number;
    /** How last use was read, e.g. `by mtime: noatime mount`; for `live`, the whole rule it swept by. */
    by: string;
    /** The age in minutes past which an entry outside `incremental` was stale; null: none was (sweepAge). */
    minutes: number | null;
    /** What the sweep took: `live`, what a live build holding the target cannot be using (sweepUnderLiveBuild). */
    scope: SweepScope | "live";
    /** Stale entries that could not be deleted, with the error. */
    failed: string[];
    /** Why the target was left whole (a build holds a lock, a process uses it), if it was. */
    kept?: string;
};

/**
 * Delete every stale entry directly inside the target's artifact folders (see the header; with `scope` `trim` every
 * incremental entry too) while holding cargo's locks; a target in use is left whole (`kept` says why). Writes nothing,
 * so it also works on a full disk. `dryRun` only counts. `probes` say who uses the target: the live machine unless a
 * test injects its own process list. `holdOff` gives a reason to leave it whole, checked under the locks (the keeper's
 * state/disk-keep.pause).
 */
export function sweepStaleArtifacts(
    target: string,
    staleMinutes: number,
    dryRun: boolean,
    probes: UseProbes = LIVE_PROBES,
    holdOff: () => string | null = () => null,
    scope: SweepScope = "stale",
): SweepResult {
    const age = sweepAge(scope, staleMinutes, (minutes) => timeSource(target, minutes));
    const result: SweepResult = { artifacts: 0, bytes: 0, by: age.why, minutes: age.minutes, scope, failed: [] };
    // Only ever run under cargo's locks.
    const outcome = whileIdle(
        target,
        () =>
            deleteEntries(
                target,
                staleEntries(target, age.atime, cutoffOf(age.minutes), scope),
                dryRun,
                result,
                probes,
            ),
        probes,
        holdOff,
    );
    if (!outcome.ran) result.kept = outcome.reason;
    return result;
}

/** Every entry directly inside the target's artifact folders that `scope` takes, with the bytes it frees. */
function staleEntries(
    target: string,
    atime: boolean,
    cutoffMs: number,
    scope: SweepScope,
): { path: string; bytes: number }[] {
    const stale: { path: string; bytes: number }[] = [];
    for (const root of artifactRoots(target)) {
        let names: string[];
        try {
            names = readdirSync(root);
        } catch {
            continue;
        }
        // Every use is before an infinite cutoff: a trim takes every incremental entry that holds no cargo lock.
        const cutoff = scope === "trim" && basename(root) === "incremental" ? Number.POSITIVE_INFINITY : cutoffMs;
        for (const name of names) {
            if (CARGO_LOCKS[name] === true) continue;
            const path = join(root, name);
            const bytes = staleBytes(path, atime, cutoff);
            if (bytes !== null) stale.push({ path, bytes });
        }
    }
    return stale;
}

/**
 * Whether the target holds an artifact a sweep of `scope` would take now, read without cargo's locks or any process
 * probe, so the keeper looks for use (locks, processes, container mounts) only in a target with something to sweep.
 */
export function hasStaleArtifacts(target: string, staleMinutes: number, scope: SweepScope): boolean {
    const age = sweepAge(scope, staleMinutes, (minutes) => timeSource(target, minutes));
    return staleEntries(target, age.atime, cutoffOf(age.minutes), scope).length > 0;
}

/** Delete each of `stale` that no process holds open, runs or maps, counted into `result`; `dryRun` only counts. */
function deleteEntries(
    target: string,
    stale: readonly { path: string; bytes: number }[],
    dryRun: boolean,
    result: SweepResult,
    probes: UseProbes,
): void {
    if (stale.length === 0) return;
    const held = heldOpenBelow(target, Number.POSITIVE_INFINITY, probes.openFiles).map((file) => file.path);
    for (const entry of stale) {
        if (held.some((path) => within(path, entry.path))) continue;
        if (!dryRun) {
            try {
                rmSync(entry.path, { recursive: true, force: true });
            } catch (error) {
                result.failed.push(`${entry.path} (${error instanceof Error ? error.message : String(error)})`);
                continue;
            }
        }
        result.artifacts += 1;
        result.bytes += entry.bytes;
    }
}

/** What a sweep of `target` freed, in GB and exact bytes, or why it freed nothing. */
export function sweepLine(target: string, swept: SweepResult, dryRun: boolean): string {
    if (swept.kept !== undefined) return `kept ${target}: in use (${swept.kept})`;
    const trim = swept.scope === "trim";
    const live = swept.scope === "live";
    const age =
        swept.minutes === null
            ? `incremental only, ${swept.by}`
            : live
              ? swept.by
              : `unused for ${swept.minutes} min${trim ? ", or incremental" : ""}, ${swept.by}`;
    const failed =
        swept.failed.length === 0 ? "" : `; ${swept.failed.length} could not be deleted, e.g. ${swept.failed[0]}`;
    const under = live ? " under a live build" : "";
    if (swept.artifacts === 0) return `swept ${target}${under}: no artifacts ${age}${failed}`;
    const freed = `${gb(swept.bytes / GIB)} (${swept.bytes} bytes)`;
    const what = trim ? "stale or incremental artifacts" : "stale artifacts";
    return dryRun
        ? `would sweep ${swept.artifacts} ${what} from ${target}${under} (${age}), freeing ${freed}`
        : `swept ${swept.artifacts} ${what} from ${target}${under} (${age}), freed ${freed}${failed}`;
}

/**
 * The keeper's fallback when it fails anyway (free disk or config unreadable, anything unforeseen): sweep the stale
 * artifacts out of every target nothing uses, the one step that needs nothing but deletions. A target in use (a jawan
 * or process working in its checkout, a build holding its lock, anything a wipe checks) is kept whole; one a held clone
 * keeps between its builds (softHold: a live jawan pinned to it, a held build slot) is only trimmed, as the keeper
 * would. It reads no free disk and takes no keeper lock, honours state/disk-keep.pause, writes logs/disk.log only once
 * it has deleted something, and never throws. Returns its lines.
 */
export function fallbackSweep(failure: unknown, echo: boolean, dryRun: boolean): string[] {
    const lines: string[] = [];
    const log = new DiskLog(dryRun);
    if (dryRun) log.open();
    const say = (line: string): void => {
        lines.push(line);
        if (echo) out(line);
        log.add(line);
    };
    try {
        say(`disk keeper failed (${describe(failure)}): sweeping stale artifacts out of every idle target instead`);
        const pause = diskPause();
        if (pause !== null) {
            say(`paused by pid ${pause.pid} (state/disk-keep.pause): deleting nothing`);
            return lines;
        }
        let staleMinutes = DEFAULT_DISK_SWEEP_STALE_MINUTES;
        try {
            staleMinutes = diskSweepStaleMinutes(loadMachine());
        } catch (error) {
            say(`${describe(error)}: sweeping what was unused for the default ${staleMinutes} min`);
        }
        let checkouts: Checkout[] = [];
        let targets: BuildDir[] = [];
        try {
            checkouts = projectCheckouts();
            targets = checkouts.flatMap(buildDirs).filter((dir) => dir.kind === "target");
        } catch (error) {
            say(`cannot list the checkouts' targets: ${describe(error)}`);
        }
        for (const dir of targets) {
            const target = dir.path;
            try {
                const holders = currentHolders();
                const use = checkoutUse(dir.checkout, holders, checkouts);
                if (use !== null) {
                    say(`kept ${target}: in use (${use})`);
                    continue;
                }
                const scope = softHold(dir.checkout, holders) === null ? "stale" : "trim";
                const swept = sweepStaleArtifacts(target, staleMinutes, dryRun, LIVE_PROBES, () => null, scope);
                if (!dryRun && swept.artifacts > 0) log.open();
                say(sweepLine(target, swept, dryRun));
            } catch (error) {
                say(`cannot sweep ${target}: ${describe(error)}`);
            }
        }
    } catch (error) {
        lines.push(`the fallback sweep stopped: ${describe(error)}`);
    } finally {
        const unwritten = log.flush();
        if (unwritten !== null) warn(`disk keeper: ${unwritten}`);
    }
    return lines;
}
