// The disk hold: a build folder in use is never deleted, so when the keeper ends under the emergency level with only
// such folders left, it pauses new jobs instead (state/disk-hold.json). While the hold lasts queued jawan runs stay
// queued, a new jawan run is queued instead of started (unless started with `--now`), and the tick starts no
// scheduled job; running work goes on and frees its folders when it ends. The hold posts one inbox item when it
// starts. Each keeper run that ends the same way renews it; one that ends over the emergency level, or a tick that
// finds free disk back over the floor, lifts it, and an unrenewed hold lapses after DISK_HOLD_MINUTES.
import { existsSync, rmSync } from "node:fs";
import { loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, writeJsonAtomic } from "../core/util.ts";
import { addInboxItem } from "../records/inbox.ts";
import type { KeepReport } from "./disk.ts";
import { type BuildDir, within } from "./disk-scan.ts";
import { DiskLog, describe, gb, machineFloor } from "./disk-state.ts";
import { targetVolumesInUse } from "./docker-targets.ts";
import { targetsInUse } from "./live-builds.ts";
import { measureVolume } from "./measure.ts";

/** Why new jobs wait, since when, and until when unless a keeper run renews it. */
export type DiskHold = { reason: string; since: string; until: string };

/** How long a hold lasts without a keeper run renewing it. */
export const DISK_HOLD_MINUTES = 30;

/** The live hold, or null when there is none or it lapsed. */
export function currentDiskHold(): DiskHold | null {
    const hold = readJson<DiskHold | null>(paths.diskHold(), null);
    if (hold === null || typeof hold.reason !== "string" || typeof hold.until !== "string") return null;
    return Date.parse(hold.until) > now().getTime() ? hold : null;
}

/** `new jobs paused (since <time>): <reason>`. */
export const diskHoldText = (hold: DiskHold): string => `new jobs paused (since ${hold.since}): ${hold.reason}`;

/** A build folder the keeper left because it is in use, and why; for a Docker volume, `docker volume <name> (<size>)`. */
export type InUse = { path: string; reason: string };

/**
 * The volumes a keeper run could not look inside, as `docker volume <name> (<size>)` with why, listed like the folders
 * in use: by the run's last line, the disk-full alert and a gate's low-disk refusal (disk-before-work.ts).
 */
export const uncheckedLeft = (report: KeepReport): InUse[] =>
    report.uncheckedVolumes.map((volume) => ({
        path: `docker volume ${volume.name} (${volume.sizeGB === null ? "size unknown" : gb(volume.sizeGB)})`,
        reason: `could not look inside it: ${volume.reason}`,
    }));

/** `<path> (<why>), ...`: items left behind, as a keeper line or a gate's refusal names them. */
export const leftText = (items: readonly InUse[]): string =>
    items.map((left) => `${left.path} (${left.reason})`).join(", ");

/**
 * The end of a keeper run on `machine`: its `done` line (still under the floor, naming each Docker volume left
 * unchecked, each build folder and cargo-target Docker volume left in use, then `leftAlone`, the regrown folders left
 * alone; `notMine`: free disk came back before the keeper freed anything), then, unless a dry run, the hold settled
 * (settleDiskHold) and its line.
 */
export function endKeeperRun(
    machine: string,
    report: KeepReport,
    notMine: boolean,
    leftAlone: string,
    say: (line: string) => void,
): void {
    const { freeAfterGB, floorGB, emergencyGB } = report;
    const volumesInUse = freeAfterGB < floorGB ? targetVolumesInUse(report.dockerVolumes) : [];
    const unchecked = uncheckedLeft(report);
    const inUse = leftText([...report.inUseLeft, ...volumesInUse]);
    const inUseText = inUse === "" ? "" : `; left in use: ${inUse}`;
    // A volume it could not look inside may hold idle build output: the line must not say nothing more is free.
    const nothingMore =
        unchecked.length === 0
            ? "nothing more is rebuildable and free right now"
            : `nothing more it could look at is rebuildable and free right now; left unchecked, kept whole: ${leftText(unchecked)}`;
    const freed = `free ${gb(report.freeBeforeGB)} -> ${gb(freeAfterGB)}`;
    say(
        freeAfterGB >= floorGB
            ? `done: ${freed}${notMine ? ", freed by another process meanwhile, not the keeper" : ""}`
            : `done, still under the floor: ${freed}; ${nothingMore}${inUseText}${leftAlone}`,
    );
    if (report.dryRun) return;
    const disk = { freeGB: freeAfterGB, emergencyGB, floorGB };
    const held = settleDiskHold(machine, disk, { inUseLeft: report.inUseLeft, volumesInUse, unchecked });
    if (held !== null) say(held);
}

/**
 * After a keeper run: under the emergency level with build folders in use left, hold new jobs (renewing a live hold;
 * a new one posts an inbox item naming the folders, the cargo-target Docker volumes running containers use,
 * `volumesInUse`, and the Docker volumes it could not look inside, `unchecked`); over the emergency level, lift any
 * hold. Returns the line for the keeper's log, or null when nothing changed. A failed write is reported in the line,
 * never thrown: disk never stops the keeper.
 */
function settleDiskHold(
    machine: string,
    disk: { freeGB: number; emergencyGB: number; floorGB: number },
    left: { inUseLeft: readonly InUse[]; volumesInUse: readonly InUse[]; unchecked: readonly InUse[] },
): string | null {
    const { inUseLeft, volumesInUse, unchecked } = left;
    if (disk.freeGB >= disk.emergencyGB) return releaseDiskHold(`free ${gb(disk.freeGB)} is over the emergency level`);
    if (inUseLeft.length === 0) return null;
    const live = currentDiskHold();
    const at = now();
    const hold: DiskHold = {
        reason: `free ${gb(disk.freeGB)} is under the emergency level ${gb(disk.emergencyGB)} and only build folders in use are left`,
        since: live?.since ?? at.toISOString(),
        until: new Date(at.getTime() + DISK_HOLD_MINUTES * 60_000).toISOString(),
    };
    if (unchecked.length > 0) hold.reason += ", besides docker volumes the keeper could not look inside";
    try {
        writeJsonAtomic(paths.diskHold(), hold);
    } catch (error) {
        return `new jobs not paused: cannot write ${paths.diskHold()} (${error instanceof Error ? error.message : String(error)})`;
    }
    if (live !== null) return null;
    const list = (items: readonly InUse[]): string => items.map((item) => `- ${item.path}: ${item.reason}`).join("\n");
    const section = (title: string, items: readonly InUse[]): string[] =>
        items.length === 0 ? [] : ["", title, list(items)];
    const deleted =
        unchecked.length === 0
            ? "The keeper deleted every build folder nothing uses; these are in use, and a folder in use is never deleted:"
            : "The keeper deleted every build folder nothing uses, but could not look inside some Docker volumes (below), " +
              "which may still hold idle build output. These folders are in use, and a folder in use is never deleted:";
    const body = [
        `Free disk on ${machine} is ${gb(disk.freeGB)}, under the emergency level ${gb(disk.emergencyGB)} (floor ${gb(disk.floorGB)}).`,
        deleted,
        list(inUseLeft),
        ...section(
            "Docker volumes of cargo build output that running containers use (never emptied while in use):",
            volumesInUse,
        ),
        ...section(
            "Docker volumes left unchecked: the keeper could not look inside them, so it kept them whole " +
                "(free them by hand, or fix why and run `bin/toli disk keep`):",
            unchecked,
        ),
        "",
        "New jobs are paused: queued jawan runs stay queued, new ones queue, and no scheduled job starts. Running work",
        "goes on; as it ends, the keeper frees its folders and lifts the pause once free disk is over the emergency level.",
        "This machine's disk is its own lead's job: anything that is not rebuildable build output waits on the user.",
    ].join("\n");
    const title =
        unchecked.length === 0
            ? `disk full on ${machine}: new jobs paused, only build folders in use left`
            : `disk full on ${machine}: new jobs paused, build folders in use and ${unchecked.length} unchecked docker volume(s) left`;
    try {
        addInboxItem(machine, title, body);
    } catch (error) {
        return `new jobs paused (${hold.reason}); inbox alert not posted: ${error instanceof Error ? error.message : String(error)}`;
    }
    return `new jobs paused until free disk is over the emergency level (${hold.reason}); alert posted to the inbox`;
}

/** Lift the hold, if one is set; returns the line saying so (with `why`), or null when there was none. */
export function releaseDiskHold(why: string): string | null {
    if (readJson<DiskHold | null>(paths.diskHold(), null) === null) return null;
    try {
        rmSync(paths.diskHold(), { force: true });
    } catch (error) {
        return `new jobs still paused: cannot remove ${paths.diskHold()} (${error instanceof Error ? error.message : String(error)})`;
    }
    return `new jobs resume: ${why}`;
}

/**
 * Every build folder still on disk that the run kept because it is in use, with why: the targets a live build uses
 * first (naming that build), then each other folder kept for a reason (a jawan, gate, subagent or process in its
 * checkout, cargo's locks, open files, a container's mount), deleted folders and those inside them left out.
 */
export function foldersInUse(
    dirs: readonly BuildDir[],
    done: ReadonlySet<string>,
    kept: ReadonlyMap<string, { reason: string }>,
): InUse[] {
    const gone = (path: string): boolean => done.has(path) || [...done].some((dir) => within(path, dir));
    const targets = dirs.flatMap((dir) => (dir.kind === "target" && !gone(dir.path) ? [dir.path] : []));
    const left = new Map(targetsInUse(targets).map((entry) => [entry.path, entry.reason]));
    for (const [path, { reason }] of kept)
        if (!left.has(path) && !gone(path) && existsSync(path)) left.set(path, reason);
    return [...left].map(([path, reason]) => ({ path, reason }));
}

/**
 * The tick's check on a disk hold: no keeper runs while free disk is over the floor, so a hold whose disk came back
 * there by itself (work ended, space freed by hand) is lifted here. Returns the line saying so, or null. Never throws.
 */
export function liftDiskHoldWhenFree(): string | null {
    try {
        if (currentDiskHold() === null) return null;
        const volume = measureVolume(paths.root());
        if (typeof volume === "string") return null;
        const free = volume.freeGB;
        if (free < machineFloor(loadMachine(), volume.totalGB).floorGB) return null;
        const lifted = releaseDiskHold(`free ${gb(free)} is back over the floor`);
        if (lifted === null) return null;
        const log = new DiskLog(false);
        log.open();
        log.add(lifted);
        return `disk keeper: ${lifted}`;
    } catch (error) {
        return `disk keeper: disk hold not checked: ${describe(error)}`;
    }
}
