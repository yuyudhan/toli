// The disk keeper: low free disk is never a reason to stop work. When free space on toli's volume is under its floor
// (capacity.diskKeepGB in config/machine.json, default 60, capped at 15% of the volume's size so a small disk is never
// emptied), it deletes rebuildable output only, cheapest to rebuild first and oldest first within each step, until
// free space is back at the floor:
//   0. a `<target>.toli-wipe-<ms>` folder a killed keeper renamed aside and never deleted (cargo-lock.ts), whole;
//   1. Docker's build cache, whole, unless a pull or build runs (docker-prune.ts), then build output finished
//      no-mistakes runs left in their worktrees (no-mistakes-runs.ts), then Docker build-cache volumes no container
//      mounts (docker-volumes.ts), then stale artifacts out of the `target/` folders of checkouts nothing uses
//      (stale-sweep.ts: entries of `<profile>/{deps,build,.fingerprint,incremental}` unused for
//      capacity.diskSweepStaleMinutes), re-measuring after each, then whole `target/` folders of those checkouts only
//      if free disk is still under the floor (no running jawan or live subagent in it, no process working there, no
//      live build compiling into it: a cargo or rustc, a held heavy-build slot or a running gate, live-builds.ts); a
//      held clone's target (disk-scan.ts softHold) is not deleted over the emergency level, but under it after step 5;
//      still under the floor after 2, held targets are trimmed (T3133), others a live build holds swept (live-sweep.ts);
//   2. `node_modules/` and `dist/` of those idle checkouts, except a project main clone's `node_modules/` (builds run
//      there between jobs and cannot reinstall dependencies themselves; cargo rebuilds a wiped `target/` on its own).
//      One deleted within 6 h that grew back to under 2 GB (du read in full) stays over the emergency level (T2122);
//   3. unused images, not while a pull or build runs and not every minute (docker-prune.ts);
//   4. sccache past min(its own cap, capacity.sccacheCapGB), then Go's build cache unless a go build is live;
// Under the emergency level (max(5 GB, 3% of the disk), at most the floor) it goes on, re-checking free disk after
// each item and stopping once it is over that level:
//   5. Docker volumes of idle build output that no running container uses, never one that may hold data, then idle
//      cargo-target volumes emptied in place; every run lists those volumes with their users (docker-targets.ts);
//   6. last resort: Playwright's browser cache, unless a process holds a file in it open.
// A build folder in use never goes whole (a held checkout's target is only trimmed); nothing goes of one under cargo's
// locks or a live build (live-builds.ts), or holding open files. A run ending under the emergency level with only such
// folders left pauses new jobs and alerts the inbox (disk-hold.ts); one under the floor names each folder it left.
// Only git-ignored, wholly untracked folders are candidates, so sources, git data and uncommitted work are never
// touched. A folder a live Docker container mounts (a bind, a volume's mountpoint, a mount hung on it inside a bind)
// is never deleted at any step, the last resort included (container-mounts.ts). Every action goes to logs/disk.log.
// It runs inline before every jawan start; the minute tick starts it detached (disk-before-work.ts), so a keeper
// slowed by a starved disk never holds the tick up.
// A live pid in state/disk-keep.pause (touched within 2 h) holds it off. It logs its start and each step's start at
// once (T1430), the rest once it has freed something; if it fails, a fallback sweeps idle targets' stale artifacts.
// capacity.diskKeep false switches all of this off but `bin/toli disk keep` by hand: low disk then only alerts the
// inbox (disk-alert.ts). Details: docs/disk.md.
import { rmSync } from "node:fs";
import { loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { ToliError, warn } from "../core/util.ts";
import { dryRun as envDryRun } from "../jobs/os-scheduler.ts";
import { cacheVolumeNames, freeCacheVolumes } from "./cache-volumes.ts";
import { wipeNow } from "./cargo-lock.ts";
import { containerUseOnce } from "./container-mounts.ts";
import { diskKeepSetting } from "./disk-alert.ts";
import { playwrightBrowsers, shrinkCompilerCaches } from "./disk-caches.ts";
import { currentDiskHold, endKeeperRun, foldersInUse, type InUse, releaseDiskHold } from "./disk-hold.ts";
import { RecentDeletions } from "./disk-regrown.ts";
import {
    type BuildDir,
    buildDirs,
    checkoutUse,
    currentHolders,
    type Holders,
    openBelow,
    projectCheckouts,
    sizeGB,
    softHold,
    wipeLeftovers,
} from "./disk-scan.ts";
import {
    claimKeeper,
    DiskLog,
    diskPause,
    expirePause,
    gb,
    KEEPER_LOCK,
    keeperVoice,
    logSkipOnce,
    machineFloor,
    PAUSE_EXPIRY_MS,
    pauseHold,
    releaseKeeper,
} from "./disk-state.ts";
import { pruneBuildCache, pruneDocker } from "./docker-prune.ts";
import { freeIdleVolumes, hostKeeperDocker, sayTargetVolumes, type TargetVolumeReport } from "./docker-targets.ts";
import { HELD_TRIM_STEP, keeperSweep } from "./keeper-sweep.ts";
import { targetsInUse } from "./live-builds.ts";
import { measureDisk, measureVolume } from "./measure.ts";
import { freeRunWorktrees } from "./no-mistakes-runs.ts";
import { removeTree } from "./remove-tree.ts";
import { diskEmergencyGB } from "./resources.ts";
import type { UncheckedVolume } from "./throwaway-image.ts";

export type KeepOptions = {
    /** Overrides the floor (capacity.diskKeepGB, capped at 15% of the disk); not capped itself. */
    floorGB?: number;
    /** Plan only: report what would go, counting each folder's size as freed. Also on with TOLI_DRY_RUN=1. */
    dryRun?: boolean;
    /** Also print each line (the CLI); every line goes to logs/disk.log either way. */
    echo?: boolean;
};

export type KeepReport = {
    floorGB: number;
    /**
     * Free disk under which idle build volumes and Playwright's browsers go too (steps 5 and 6), and under which a run
     * left with build folders in use only pauses new jobs: max(5 GB, 3% of the disk), at most the floor.
     */
    emergencyGB: number;
    /** Why the floor is under capacity.diskKeepGB, when the 15% cap lowered it. */
    floorNote?: string;
    diskTotalGB: number;
    freeBeforeGB: number;
    freeAfterGB: number;
    dryRun: boolean;
    /** False when free space was already at or above the floor, another keeper is running, or a pause holds it. */
    ran: boolean;
    /** The live pid in state/disk-keep.pause that held the keeper off, if one did. */
    pausedBy?: number;
    /** True when the last resort ran: under the emergency level, Playwright's browsers went too (step 6). */
    lastResort: boolean;
    /** Build folders left in use, with why, when the run ended still under the floor; else empty. */
    inUseLeft: InUse[];
    /** Cargo-target Docker volumes found when the run started, with sizes and who uses them (docker-targets.ts). */
    dockerVolumes: TargetVolumeReport[];
    uncheckedVolumes: UncheckedVolume[];
    /** True when new jobs are paused after this run: under the emergency level with only folders in use left. */
    jobsPaused: boolean;
    /** False when capacity.diskKeep is false (or invalid): toli deletes nothing on its own, only this run by hand. */
    automatic: boolean;
    lines: string[];
};

/** `floor X GB`, with why when the cap lowered it. */
export const floorText = (report: KeepReport): string =>
    `floor ${gb(report.floorGB)}${report.floorNote === undefined ? "" : ` (${report.floorNote})`}`;

function freeGB(): number {
    const free = measureDisk(paths.root());
    if (typeof free === "string") throw new ToliError(`cannot read free disk: ${free}`);
    return free;
}

/**
 * Free disk up to the floor, in the order above. Never throws for a failed deletion or a failed write; it logs and
 * moves on. It throws only when it cannot start (free disk or config unreadable): see fallbackSweep.
 */
export function keepDisk(options: KeepOptions = {}): KeepReport {
    const dryRun = options.dryRun === true || envDryRun();
    const machine = loadMachine();
    const volume = measureVolume(paths.root());
    if (typeof volume === "string") throw new ToliError(`cannot read free disk: ${volume}`);
    const freeBeforeGB = volume.freeGB;
    // An explicit floor is the caller's choice; the configured one is capped so a small disk is never emptied.
    const floor = options.floorGB === undefined ? machineFloor(machine, volume.totalGB) : { floorGB: options.floorGB };
    const floorGB = floor.floorGB;
    const report: KeepReport = {
        floorGB,
        emergencyGB: diskEmergencyGB(floorGB, volume.totalGB),
        ...(floor.note === undefined ? {} : { floorNote: floor.note }),
        diskTotalGB: volume.totalGB,
        freeBeforeGB,
        freeAfterGB: freeBeforeGB,
        dryRun,
        ran: false,
        lastResort: false,
        inUseLeft: [],
        dockerVolumes: [],
        uncheckedVolumes: [],
        jobsPaused: false,
        automatic: diskKeepSetting(machine) === true,
        lines: [],
    };
    if (freeBeforeGB >= floorGB) {
        const released = dryRun ? null : releaseDiskHold(`free ${gb(freeBeforeGB)} is back over the floor`);
        if (released !== null) keeperVoice(report.lines, options.echo === true, new DiskLog(false)).sayNow(released);
        report.jobsPaused = currentDiskHold() !== null;
        return report;
    }
    const log = new DiskLog(dryRun);
    if (dryRun) log.open();
    const { show, say, sayNow } = keeperVoice(report.lines, options.echo === true, log);
    // Why the keeper does not run this time: reported every time, logged only when the reason (`key`) changes.
    const skip = (key: string, reason: string): KeepReport => {
        const line = `free ${gb(freeBeforeGB)} < ${floorText(report)}: ${reason}`;
        show(line);
        report.jobsPaused = currentDiskHold() !== null;
        logSkipOnce(log, key, line);
        return report;
    };
    // A pause past its expiry is dropped, once, with a line saying so; on a full disk the line waits in memory.
    const expired = expirePause();
    if (expired !== null) {
        say(`pause by pid ${expired} expired after ${PAUSE_EXPIRY_MS / 3_600_000} h; cleaning resumed`);
        log.flush();
    }
    const pause = diskPause();
    if (pause !== null) {
        report.pausedBy = pause.pid;
        const why = pause.reason === "" ? "" : ` (${pause.reason})`;
        return skip(`paused ${pause.pid}`, `paused by pid ${pause.pid}${why} (state/disk-keep.pause)`);
    }
    const claim = claimKeeper();
    if (claim.kind === "held")
        return skip(`keeper ${claim.pid}`, `another disk keeper (pid ${claim.pid}) is already running`);
    try {
        rmSync(paths.diskKeepSkip(), { force: true });
    } catch {
        // Not a file (or not ours to remove): the next skip just logs its reason once more.
    }
    report.ran = true;
    try {
        let simulated = 0;
        const free = (): number => (dryRun ? freeBeforeGB + simulated : freeGB());
        const enough = (): boolean => free() >= floorGB;
        sayNow(`free ${gb(freeBeforeGB)} < ${floorText(report)}: freeing build output until free space is back there`);
        if (claim.kind === "unwritable")
            say(`cannot write ${paths.lock(KEEPER_LOCK)} (${claim.reason}): freeing without the keeper lock`);
        // A step's start, with free disk then, when free disk is still under `levelGB` (the floor by default).
        const begin = (step: string, what: string, levelGB = floorGB): void => {
            if (free() < levelGB) sayNow(`starting ${step}: ${what} (free ${gb(free())})`);
        };
        const { docker, reach } = hostKeeperDocker(report, say); // `docker info` and `system df -v` once per run.
        report.dockerVolumes = sayTargetVolumes(docker, say);
        const checkouts = projectCheckouts();
        const dirs = checkouts.flatMap(buildDirs).sort((a, b) => a.mtimeMs - b.mtimeMs);
        const backBefore = enough(); // Listing build folders takes minutes under load; space may come back (T1901).
        /** Folders deleted (or, in a dry run, counted as deleted), and why each other one was kept: in use, or tried. */
        const done = new Set<string>();
        const kept = new Map<string, { reason: string; tried: boolean }>();
        /**
         * A folder a live container mounts stays at every step, the last resort included: deleting it unhooks the
         * mount inside the running container (container-mounts.ts). Each kept folder is logged once.
         */
        const containerUse = containerUseOnce();
        const containerHeld = new Set<string>();
        const mounted = (path: string): boolean => {
            if (containerHeld.has(path)) return true;
            const why = containerUse(path);
            if (why === null) return false;
            containerHeld.add(path);
            kept.set(path, { reason: why, tried: true });
            say(`kept ${path}: ${why}; a folder a live container mounts is never deleted`);
            return true;
        };
        /** Delete `path` (`step` names the step, for the log) or record why it stays; a dry run only checks. */
        const remove = (path: string, step: string, deleteIt: (dryRun: boolean) => string | null): void => {
            if (mounted(path)) return;
            const before = free();
            const size = dryRun ? sizeGB(path) : 0;
            const refusal = deleteIt(dryRun);
            if (refusal !== null) {
                kept.set(path, { reason: refusal, tried: true });
                say(`kept ${path}: ${refusal}`);
                return;
            }
            done.add(path);
            if (dryRun) {
                simulated += size;
                say(`would delete ${path} (${gb(size)}, ${step})`);
                return;
            }
            log.open();
            say(`deleted ${path}, freed ${gb(Math.max(0, free() - before))} (${step})`);
        };
        // 0: a target a killed keeper renamed aside and never deleted: nothing builds into it, so it goes first, whole.
        const leftovers = checkouts.flatMap(wipeLeftovers);
        if (leftovers.length > 0) begin("step 0", `${leftovers.length} leftover folders of interrupted target wipes`);
        for (const leftover of leftovers)
            remove(leftover, "step 0: leftover of an interrupted target wipe", (dry) =>
                dry ? null : removeTree(leftover),
            );
        const recent = new RecentDeletions();
        type DeleteIt = (dir: BuildDir, dryRun: boolean) => string | null;
        /** Why `dir` stays now, and whether only while free disk is over the emergency level (softHold); null: it goes. */
        const holdOf = (dir: BuildDir, holders: Holders, emergency: boolean): { why: string; soft: boolean } | null => {
            const used = checkoutUse(dir.checkout, holders, checkouts);
            if (used !== null) return { why: used, soft: false };
            const held = emergency || dir.kind !== "target" ? null : softHold(dir.checkout, holders);
            // A live build compiling into it keeps it at every step: the wipe says so itself (live-builds.ts).
            if (held === null || targetsInUse([dir.path]).length > 0) return null;
            return { why: held, soft: true };
        };
        /** Targets of held clones left over the emergency level (softHold), tried again under it after step 5. */
        const softHeld: BuildDir[] = [];
        /**
         * Delete an idle folder of step 1 or 2; its checkout's use is checked again just before a real deletion.
         * `emergency`: free disk is under the emergency level, so a held clone's target (softHold) may go too.
         */
        const idle = (
            dir: BuildDir,
            step: string,
            deleteIt: DeleteIt,
            holders = currentHolders(),
            emergency = false,
        ): void => {
            const hold = holdOf(dir, holders, emergency) ?? (dryRun ? null : holdOf(dir, currentHolders(), emergency));
            if (hold === null) {
                remove(dir.path, step, (dry) => recent.note(dir.path, dry, deleteIt(dir, dry)));
                return;
            }
            kept.set(dir.path, { reason: hold.why, tried: false });
            if (hold.soft) softHeld.push(dir);
            const until = hold.soft ? "; kept until free disk is under the emergency level" : "";
            say(`skipped ${dir.path}: ${hold.why}${until}`);
        };
        const idleTier = (step: number, kinds: BuildDir["kind"][], deleteIt: DeleteIt): void => {
            const holders = currentHolders();
            for (const dir of dirs) {
                if (enough()) return;
                if (!kinds.includes(dir.kind)) continue;
                // A main clone's dependencies are never idle output; a run may start in a checkout meanwhile.
                if (dir.kind === "node_modules" && dir.checkout.main) {
                    say(`kept ${dir.path}: a main clone's dependencies (its builds cannot reinstall them)`);
                    continue;
                }
                const label = `step ${step}: idle ${dir.kind}`;
                const emergency = (): void =>
                    idle(dir, `${label}, under the emergency level`, deleteIt, currentHolders(), true);
                const regrown = recent.regrown(dir.path, free, report.emergencyGB, emergency);
                if (regrown === null) idle(dir, label, deleteIt, holders);
                else say(`skipped ${dir.path}: ${regrown}`);
            }
        };
        const simulate = (size: number): void => {
            simulated += size;
        };
        const cacheFreed = (freedGB: number): void => {
            simulate(freedGB);
            if (freedGB > 0) log.open();
        };
        begin("step 1", "Docker build cache, build output of finished no-mistakes runs, idle volumes and targets");
        // 1, first: Docker's build cache, which nothing on disk refers to (T1293); a dry run counts its size as freed.
        if (!enough()) cacheFreed(pruneBuildCache(reach(), dryRun, say));
        freeRunWorktrees({ dryRun, checkouts, enough, remove, say });
        // 1, before any checkout's build folder: Docker volumes of build caches no container uses, running or stopped
        // (T2232: a release lane's 120 GB target went twice while an unused 112 GB cargo-target volume stayed).
        const cache = { names: cacheVolumeNames(machine.capacity?.diskCacheVolumes), machine: machine.name };
        if (!enough() && freeCacheVolumes({ dryRun, free, stop: enough, simulate }, say, cache, docker) > 0) log.open();
        // 1 and 2: idle checkouts. Stale artifacts of idle targets go before any whole target, which goes only while
        // free disk is still under the floor after the sweep; both take cargo's locks, for builds run from elsewhere.
        const sweep = keeperSweep(machine, { dryRun, mounted, simulate, opened: () => log.open(), say });
        const sweepHolders = currentHolders();
        for (const dir of dirs)
            if (!enough() && dir.kind === "target" && holdOf(dir, sweepHolders, false) === null)
                sweep(dir.path, "step 1: stale artifacts of an idle target");
        const wipeTarget: DeleteIt = (dir, dry) => wipeNow(dir.path, dry, pauseHold);
        idleTier(1, ["target"], wipeTarget);
        begin("step 2", "node_modules and dist of idle checkouts");
        idleTier(2, ["node_modules", "dist"], (dir, dry) => {
            const open = openBelow(dir.path);
            if (open.length > 0) return `open files, e.g. ${open.join(", ")}`;
            return dry ? null : removeTree(dir.path);
        });
        // 1, still under the floor: held targets trimmed between builds (T3133), others a live build holds swept (T1041).
        for (const dir of dirs.filter((held) => held.kind === "target"))
            if (!enough()) sweep(dir.path, HELD_TRIM_STEP, holdOf(dir, sweepHolders, false) === null ? "live" : "trim");
        begin("steps 3 and 4", "Docker images, compiler caches");
        if (!enough())
            pruneDocker({ dryRun, freeGB: free(), emergencyGB: report.emergencyGB, unreachable: reach() }, say);
        shrinkCompilerCaches({ machine, dryRun, enough, say }, cacheFreed);
        // 5: under the emergency level only, Docker volumes of idle build output, before any build folder in use:
        // the incident that made this a step lost a push gate's target while a stopped stack's 23 GB target volume
        // stayed. Only until free disk is over the emergency level, like 6 and 7.
        const over = (): boolean => free() >= report.emergencyGB;
        // 1 and 2 again: a regrown folder left alone over the emergency level goes now that free disk is under it.
        recent.underEmergency(over);
        begin("step 5", "idle Docker build volumes, under the emergency level", report.emergencyGB);
        const toOver = { dryRun, free, stop: over, simulate };
        if (!enough() && !over() && freeIdleVolumes(toOver, say, docker) > 0) log.open();
        // 1 again, after the idle build volumes of 5: a held clone's target (softHold) is trimmed again, by atime only,
        // never its warm cache by mtime (T4023); it goes whole only if that is not enough (docs/disk.md).
        for (const dir of softHeld) {
            if (!over()) sweep(dir.path, "step 1: trim of a held clone's target, under the emergency level", "trim");
            if (!over())
                idle(dir, "step 1: idle target, under the emergency level", wipeTarget, currentHolders(), true);
        }
        // 6: the last resort, under the emergency level after 1 to 5: Playwright's downloaded browsers (`playwright
        // install` fetches them again), unless a process holds a file in them open. A build folder in use stays at
        // every step, here too: deleting a gate's node_modules or a jawan's target mid-run costs the whole run (T2030).
        // A run that ends under the emergency level with only such folders left pauses new jobs instead (disk-hold.ts).
        if (!over()) {
            report.lastResort = true;
            sayNow(
                `free ${gb(free())} is under the emergency level ${gb(report.emergencyGB)}: deleting Playwright's browsers; build folders in use stay`,
            );
            const browsers = playwrightBrowsers();
            if (browsers.length === 0) say("playwright: no browser cache");
            for (const path of browsers)
                if (!over())
                    remove(path, "step 6: last resort", (dry) => {
                        const open = openBelow(path);
                        if (open.length > 0) return `open files, e.g. ${open.join(", ")}`;
                        return dry ? null : removeTree(path);
                    });
        }
        const unsaved = recent.save();
        if (unsaved !== null) say(unsaved);
        report.freeAfterGB = free();
        if (report.freeAfterGB < floorGB) report.inUseLeft = foldersInUse(dirs, done, kept);
        endKeeperRun(machine.name, report, backBefore && done.size === 0, recent.leftAlone(done), say);
        report.jobsPaused = currentDiskHold() !== null;
    } finally {
        if (claim.kind === "claimed") releaseKeeper();
        const unwritten = log.flush();
        if (unwritten !== null) warn(`disk keeper: ${unwritten}`);
    }
    return report;
}
