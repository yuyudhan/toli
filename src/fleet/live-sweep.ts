// Sweep a cargo target a live build holds (T1041: a release gate held a 315 GB target for days whose superseded half
// the keeper's trim could never reach, since it keeps a target whole while a build is live in it). It takes, without
// cargo's locks (the build holds them), only what no live build using the target can be using: whole units (every
// entry carrying one cargo unit hash across a profile's deps, build, .fingerprint and incremental) that nothing read
// or wrote since before the oldest of those builds started, nor for `capacity.diskLiveSweepMinutes` (default 1440).
// A build reads every unit's fingerprint when it starts, so a unit it links stays whole. Where atime can lag a read
// (Linux relatime: up to a day) the start moves back by that lag; where it never tells a read (noatime, macOS without
// strictatime) nothing goes. Nothing a process holds open, runs or maps goes either.
// A cargo can start its fingerprint pass between the listing and a deletion (T1041 fix 1), so each unit is decided
// again under quarantine (sweepUnit): its fingerprint first takes a name cargo never reads, so no cargo can find the
// unit fresh any more; then a read or write of any of its entries since the cutoff puts it back whole; only then do
// its outputs take quarantine names too, are checked once more, and go. A crash can leave quarantined entries behind;
// the next sweep deletes them (clearQuarantine), which is always safe: cargo rebuilds a unit without its fingerprint.
import { linkSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Machine } from "../core/config.ts";
import { ToliError } from "../core/util.ts";
import { CARGO_LOCKS } from "./cargo-lock.ts";
import { heldOpenBelow, within } from "./disk-scan.ts";
import { liveBuildsUsing, processStartMs } from "./live-builds.ts";
import { artifactRoots, type SweepResult, staleBytes } from "./stale-sweep.ts";
import { atimeLag } from "./sweep-age.ts";
import { LIVE_PROBES, type UseProbes } from "./target-use.ts";

/** Default age (minutes without use) past which the keeper deletes an artifact out of a target a live build holds. */
export const DEFAULT_DISK_LIVE_SWEEP_MINUTES = 24 * 60;

/** `capacity.diskLiveSweepMinutes`: how long an artifact in a target a live build holds must go unused to be swept. */
export function diskLiveSweepMinutes(machine: Machine): number {
    const raw = machine.capacity?.diskLiveSweepMinutes;
    if (raw === undefined) return DEFAULT_DISK_LIVE_SWEEP_MINUTES;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError("config/machine.json capacity.diskLiveSweepMinutes must be a positive number");
    return raw;
}

/** A cargo unit's hash in an artifact's name: `libserde-0123456789abcdef.rlib`, `.fingerprint/serde-0123456789abcdef`. */
const UNIT_HASH = /-([0-9a-f]{16})(?:\.|$)/;

/**
 * The name prefix of an entry a sweep is deciding (sweepUnit), next to where it was: cargo reads fingerprints and
 * outputs by their exact names and `cargo clean -p` globs `<pkg>-*`, so none sees it.
 */
export const QUARANTINE = ".toli-quarantine.";

type Entry = { path: string; bytes: number };

/**
 * The units of the target's artifact folders (`roots`) nothing read or wrote at or after `cutoffMs` (by atime and
 * mtime), whole units only: every entry carrying one unit hash within a profile (its rlib, rmeta, test binary and
 * dep-info in deps, its build script folder, its fingerprint folder) goes together or not at all, so a unit whose
 * fingerprint a build read stays whole. An entry without a unit hash (an incremental session) is a unit on its own.
 * Quarantined entries are left to clearQuarantine.
 */
function liveStaleUnits(roots: readonly string[], cutoffMs: number): Entry[][] {
    const units = new Map<string, { path: string; bytes: number | null }[]>();
    for (const root of roots) {
        let names: string[];
        try {
            names = readdirSync(root);
        } catch {
            continue;
        }
        for (const name of names) {
            if (CARGO_LOCKS[name] === true || name.startsWith(QUARANTINE)) continue;
            const path = join(root, name);
            const hash = UNIT_HASH.exec(name)?.[1];
            const key = hash === undefined ? path : `${dirname(root)}\0${hash}`;
            const entry = { path, bytes: staleBytes(path, true, cutoffMs) };
            const unit = units.get(key);
            if (unit === undefined) units.set(key, [entry]);
            else unit.push(entry);
        }
    }
    const stale: Entry[][] = [];
    for (const unit of units.values()) {
        const whole = unit.flatMap((entry) => (entry.bytes === null ? [] : [{ path: entry.path, bytes: entry.bytes }]));
        if (whole.length === unit.length) stale.push(whole);
    }
    return stale;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const code = (error: unknown): string | undefined =>
    error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;

/** Delete `path` (a quarantined entry); false, the error noted in `result`, when it cannot go. */
function remove(path: string, result: SweepResult): boolean {
    try {
        rmSync(path, { recursive: true, force: true });
        return true;
    } catch (error) {
        result.failed.push(`${path} (${reason(error)})`);
        return false;
    }
}

/**
 * Delete every quarantined entry a crashed sweep left in `roots`, counted into `result`. Deleting is always safe: a
 * sweep quarantines a unit's outputs only once its fingerprint is hidden and nothing used the unit since the cutoff,
 * so no cargo is relying on them, and a unit without its fingerprint is one cargo rebuilds.
 */
function clearQuarantine(roots: readonly string[], result: SweepResult): void {
    for (const root of roots) {
        let names: string[];
        try {
            names = readdirSync(root);
        } catch {
            continue;
        }
        for (const name of names) {
            if (!name.startsWith(QUARANTINE)) continue;
            const path = join(root, name);
            const bytes = staleBytes(path, false, Number.POSITIVE_INFINITY) ?? 0;
            if (!remove(path, result)) continue;
            result.artifacts += 1;
            result.bytes += bytes;
        }
    }
}

type Moved = { path: string; to: string };

/** Give `path` its quarantine name; false when it cannot move (an entry already gone is no failure). */
function hide(path: string, moved: Moved[], result: SweepResult): boolean {
    const to = join(dirname(path), `${QUARANTINE}${basename(path)}`);
    try {
        renameSync(path, to);
    } catch (error) {
        if (code(error) !== "ENOENT") result.failed.push(`${path} (${reason(error)})`);
        return false;
    }
    moved.push({ path, to });
    return true;
}

/**
 * Put every moved entry back under its name, last moved first (outputs before the fingerprint, so a crash part way
 * leaves the fingerprint hidden). Never over anything cargo wrote under that name meanwhile: a file goes back by a
 * hard link (which fails when the name exists) and a folder by a rename (which fails over a filled one); the
 * quarantined copy is then dropped, as cargo is rebuilding that unit.
 */
function putBack(moved: readonly Moved[], result: SweepResult): void {
    for (const { path, to } of [...moved].reverse()) {
        try {
            if (lstatSync(to).isDirectory()) renameSync(to, path);
            else {
                linkSync(to, path);
                rmSync(to, { force: true });
            }
            continue;
        } catch (error) {
            const taken = code(error);
            if (taken !== "EEXIST" && taken !== "ENOTEMPTY") {
                result.failed.push(`${path} (put back: ${reason(error)})`);
                continue;
            }
        }
        remove(to, result);
    }
}

/**
 * Decide `unit` again and delete it only if nothing can be relying on it (see the header), counted into `result`.
 * 1. Its fingerprint takes its quarantine name: from here no cargo finds the unit fresh, so none starts relying on its
 *    outputs; one that looks rebuilds the unit, writing new files under the old names.
 * 2. Any entry read or written since the cutoff (a cargo found the unit fresh before step 1, reading its fingerprint; a
 *    rustc read an output) puts the unit back whole. Outputs have not moved, so a cargo that found the unit fresh
 *    never misses them.
 * 3. The outputs take quarantine names and are checked once more: one a rebuild wrote after step 2 goes back. What a
 *    rebuild writes after this is a new file under the old name, which the sweep never touches.
 * 4. The quarantined entries go, the fingerprint last.
 */
function sweepUnit(unit: readonly Entry[], cutoffMs: number, result: SweepResult): void {
    const fingerprints = unit.filter((entry) => basename(dirname(entry.path)) === ".fingerprint");
    const outputs = unit.filter((entry) => !fingerprints.includes(entry));
    const moved: Moved[] = [];
    const unused = (path: string): boolean => staleBytes(path, true, cutoffMs) !== null;
    const hidden =
        fingerprints.every((entry) => hide(entry.path, moved, result)) &&
        moved.every((entry) => unused(entry.to)) &&
        outputs.every((entry) => unused(entry.path)) &&
        outputs.every((entry) => hide(entry.path, moved, result));
    const bytes = hidden ? moved.map((entry) => staleBytes(entry.to, true, cutoffMs)) : [];
    if (!hidden || bytes.includes(null)) {
        putBack(moved, result);
        return;
    }
    for (let index = moved.length - 1; index >= 0; index -= 1) {
        const to = moved[index]?.to;
        if (to === undefined || !remove(to, result)) continue;
        result.artifacts += 1;
        result.bytes += bytes[index] ?? 0;
    }
}

/** How a sweep under a live build reads the machine; the live machine's unless a test injects its own. */
export type LiveSweepProbes = {
    /** Who uses the target: its live builds, and the open files kept back. */
    use: UseProbes;
    /** When a process started (epoch ms), null when unknown (processStartMs). */
    startedAt: (pid: number) => number | null;
    /** How far atime may lag a read under `target`, null minutes when it never tells one (atimeLag). */
    lag: (target: string) => { minutes: number | null; why: string };
    /** A reason to take nothing now (the keeper's state/disk-keep.pause). */
    holdOff: () => string | null;
};

/**
 * The live probes, built per call: target-use.ts imports (through disk-scan) this module back, so reading LIVE_PROBES at
 * module load hits it before initialization when target-use.ts is the entry.
 */
function liveSweepProbes(): LiveSweepProbes {
    return { use: LIVE_PROBES, startedAt: processStartMs, lag: atimeLag, holdOff: () => null };
}

/**
 * Clock steps and the start time's rounding: a build counts as started this much before the moment its process
 * reports, so a file it touched in its first instants is never taken.
 */
const START_SLACK_MS = 60_000;

/**
 * Sweep a target a live build holds of what no live build using it can be using (see the header), for at least
 * `minMinutes` unused. Null when no live build uses the target; `kept` when one's start or the mount's atime cannot be
 * told, or `holdOff` says wait. `dryRun` only counts.
 */
export function sweepUnderLiveBuild(
    target: string,
    minMinutes: number,
    dryRun: boolean,
    overrides: Partial<LiveSweepProbes> = {},
): SweepResult | null {
    const probes = { ...liveSweepProbes(), ...overrides };
    const using = liveBuildsUsing(target, probes.use.builds());
    const first = using[0];
    if (first === undefined) return null;
    const result: SweepResult = { artifacts: 0, bytes: 0, by: "", minutes: minMinutes, scope: "live", failed: [] };
    const starts: { label: string; startedMs: number }[] = [];
    for (const { build } of using) {
        const startedMs = build.pid === null ? null : probes.startedAt(build.pid);
        if (startedMs === null) return { ...result, kept: `${first.why}; cannot tell when ${build.label} started` };
        starts.push({ label: build.label, startedMs });
    }
    const oldest = starts.reduce((earliest, next) => (next.startedMs < earliest.startedMs ? next : earliest));
    const lag = probes.lag(target);
    if (lag.minutes === null) return { ...result, kept: `${first.why}; ${lag.why}, so a live build's artifacts stay` };
    const hold = probes.holdOff();
    if (hold !== null) return { ...result, kept: hold };
    const cutoffMs = Math.min(
        oldest.startedMs - START_SLACK_MS - lag.minutes * 60_000,
        Date.now() - minMinutes * 60_000,
    );
    const lagText = lag.minutes === 0 ? lag.why : `${lag.why}, which may lag a read by ${lag.minutes} min`;
    const started = new Date(oldest.startedMs).toISOString();
    result.by = `unused since ${new Date(cutoffMs).toISOString()}: before ${oldest.label} started at ${started} and for ${minMinutes} min, ${lagText}`;
    const roots = artifactRoots(target);
    if (!dryRun) clearQuarantine(roots, result);
    const units = liveStaleUnits(roots, cutoffMs);
    if (units.length === 0) return result;
    const held = heldOpenBelow(target, Number.POSITIVE_INFINITY, probes.use.openFiles).map((file) => file.path);
    for (const unit of units) {
        if (unit.some((entry) => held.some((path) => within(path, entry.path)))) continue;
        if (!dryRun) sweepUnit(unit, cutoffMs, result);
        else {
            result.artifacts += unit.length;
            for (const entry of unit) result.bytes += entry.bytes;
        }
    }
    return result;
}
