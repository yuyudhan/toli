// The low-disk alert, for a machine whose disk keeper is switched off (capacity.diskKeep false in
// config/machine.json): toli then deletes nothing on its own. Before every jawan start and in every minute tick it
// only reads free disk, and under the alert level (10 GB, or the keeper's emergency level when that is higher) it
// posts one inbox item naming the biggest build folders, the cargo-target Docker volumes (docker-targets.ts) and what
// the keeper would take from the caches (sccache, Go's build cache, Docker's build cache), at most once per machine
// every 6 hours (state/disk-alert.stamp), so the lead decides what goes. `bin/toli disk keep` by hand still frees space.
import { existsSync, readFileSync } from "node:fs";
import { loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, writeTextAtomic } from "../core/util.ts";
import { addInboxItem } from "../records/inbox.ts";
import { cleanGoCache, sccacheCap, trimSccache } from "./disk-caches.ts";
import { buildDirs, projectCheckouts, sizeGB } from "./disk-scan.ts";
import { describe, gb, machineFloor, startDetachedDisk } from "./disk-state.ts";
import { noteBuildCache } from "./docker-prune.ts";
import { listTargetVolumes, targetVolumeLine } from "./docker-targets.ts";
import { measureVolume } from "./measure.ts";
import { runBuildDirs, runWorktrees } from "./no-mistakes-runs.ts";
import { diskEmergencyGB } from "./resources.ts";

/** Free disk (GB) under which the alert goes out, unless the emergency level is higher. */
export const DISK_ALERT_GB = 10;
/** At most one alert per machine in this long. */
export const DISK_ALERT_EVERY_MS = 6 * 60 * 60_000;
/** How many of the biggest build folders the alert names. */
const BIGGEST = 10;

/**
 * `capacity.diskKeep`: whether toli frees disk on its own (true by default), or why the value is invalid, which
 * switches automatic deletion off, never on.
 */
export function diskKeepSetting(machine: Machine): boolean | string {
    const raw: unknown = machine.capacity?.diskKeep;
    if (raw === undefined) return true;
    return typeof raw === "boolean" ? raw : "config/machine.json capacity.diskKeep must be true or false";
}

/** The free disk under which the alert goes out on a volume of `totalGB`. */
function alertLevelGB(machine: Machine, totalGB: number): number {
    return Math.max(DISK_ALERT_GB, diskEmergencyGB(machineFloor(machine, totalGB).floorGB, totalGB));
}

/** Whether an alert went out within DISK_ALERT_EVERY_MS (the stamp holds its ISO time; an unreadable one: no). */
function alertedRecently(): boolean {
    const file = paths.diskAlertStamp();
    if (!existsSync(file)) return false;
    try {
        const at = Date.parse(readFileSync(file, "utf8").trim());
        return Number.isFinite(at) && now().getTime() - at < DISK_ALERT_EVERY_MS;
    } catch {
        return false;
    }
}

/**
 * With the keeper off: under the alert level and not alerted within 6 h, post the alert (`inline`, a jawan start) or
 * start `bin/toli disk alert` detached (the minute tick, which never waits on sizing folders). Returns what it did, or
 * null when nothing was due. A dry run only says what it would do. Never throws: disk never stops work.
 */
export function diskAlertBeforeWork(mode: "inline" | "detached", dryRun: boolean): string | null {
    try {
        const machine = loadMachine();
        const volume = measureVolume(paths.root());
        if (typeof volume === "string")
            return `disk keeper off (capacity.diskKeep false): cannot read free disk (${volume})`;
        const levelGB = alertLevelGB(machine, volume.totalGB);
        if (volume.freeGB >= levelGB || alertedRecently()) return null;
        const why = `disk keeper off (capacity.diskKeep false): free ${gb(volume.freeGB)} < ${gb(levelGB)}`;
        if (dryRun) return `${why}: would alert the inbox (dry run)`;
        writeTextAtomic(paths.diskAlertStamp(), `${now().toISOString()}\n`);
        if (mode === "detached") {
            startDetachedDisk(["alert"]);
            return `${why}: alerting the inbox in the background, deleting nothing`;
        }
        return `${why}: alerted the inbox (${postDiskAlert(machine)}), deleting nothing`;
    } catch (error) {
        return `disk keeper off (capacity.diskKeep false): low-disk alert failed: ${describe(error)}`;
    }
}

/**
 * Post the low-disk alert now, naming the biggest build folders of the project checkouts and of no-mistakes run
 * worktrees (each with its run and status), every cargo-target Docker volume with its size and who uses it and, one
 * line each, what the keeper would trim from sccache, clean from Go's build cache and prune of Docker's build cache (a
 * dry run of its steps 1 and 4: nothing is deleted); returns the inbox item's path.
 */
function postDiskAlert(machine: Machine): string {
    const volume = measureVolume(paths.root());
    if (typeof volume === "string") throw new Error(`cannot read free disk: ${volume}`);
    const levelGB = alertLevelGB(machine, volume.totalGB);
    const dirs = [
        ...projectCheckouts().flatMap((checkout) => buildDirs(checkout)),
        ...runWorktrees().flatMap((tree) => runBuildDirs(tree.checkout)),
    ];
    const folders = dirs
        .map((dir) => ({ path: dir.path, project: dir.checkout.project, size: sizeGB(dir.path) }))
        .sort((a, b) => b.size - a.size)
        .slice(0, BIGGEST);
    const listed =
        folders.length === 0
            ? "No build folders in the project checkouts or no-mistakes run worktrees."
            : `Biggest build folders:\n${folders.map((dir) => `- ${gb(dir.size)} ${dir.path} (${dir.project})`).join("\n")}`;
    const volumes: string[] = [];
    const targetVolumes = listTargetVolumes();
    if (typeof targetVolumes === "string")
        volumes.push(`Docker cargo-target volumes: cannot tell who uses them (${targetVolumes}).`, "");
    else if (targetVolumes.length > 0)
        volumes.push(
            `Docker volumes of cargo build output:\n${targetVolumes.map((volume) => `- ${targetVolumeLine(volume)}`).join("\n")}`,
            "",
        );
    const cacheLines: string[] = [];
    const note = (line: string): void => {
        cacheLines.push(`- ${line}`);
    };
    trimSccache(true, sccacheCap(machine, note), note);
    cleanGoCache(true, note);
    noteBuildCache(note);
    const caches =
        cacheLines.length === 0
            ? "No caches (sccache, Go, Docker build cache) on this machine."
            : `Caches (reported only, nothing deleted):\n${cacheLines.join("\n")}`;
    const title = `disk low on ${machine.name}: ${gb(volume.freeGB)} free`;
    const body = [
        `Free disk on ${machine.name} is ${gb(volume.freeGB)} of ${gb(volume.totalGB)}, under ${gb(levelGB)}.`,
        "capacity.diskKeep is false, so toli deletes nothing on its own; the next alert comes 6 h after this one at the earliest.",
        "",
        listed,
        "",
        ...volumes,
        caches,
        "",
        "To free space: `bin/toli disk keep --dry-run` lists what the keeper would delete, `bin/toli disk keep` deletes it.",
        "This machine's disk is its own lead's job (docs/sardars.md): decide what goes; anything that is not rebuildable",
        "build output waits on the user as a hold. Other machines' leads only advise.",
    ].join("\n");
    return addInboxItem(machine.name, title, body);
}

/** `toli disk alert`: post the low-disk alert now, whatever free disk and the last alert are. */
export function diskAlertCommand(): void {
    const path = postDiskAlert(loadMachine());
    writeTextAtomic(paths.diskAlertStamp(), `${now().toISOString()}\n`);
    out(`disk alert: ${path}`);
}
