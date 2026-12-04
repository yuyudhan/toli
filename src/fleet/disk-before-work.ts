// The disk keeper before work starts (src/fleet/disk.ts): inline before each jawan launch, detached from the minute
// tick. With capacity.diskKeep false nothing is deleted: low disk only alerts the inbox (disk-alert.ts). A gate
// (`gate run`, `push --gate`, the pre-push hook) is the one start that free disk can refuse: it runs the keeper first
// and refuses while free disk is still under the floor (diskBeforeGate, T3133).
import { loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { dryRun as envDryRun } from "../jobs/os-scheduler.ts";
import { floorText, type KeepReport, keepDisk } from "./disk.ts";
import { diskAlertBeforeWork, diskKeepSetting } from "./disk-alert.ts";
import { leftText, liftDiskHoldWhenFree, uncheckedLeft } from "./disk-hold.ts";
import { describe, gb, keepDiskDetached, machineFloor } from "./disk-state.ts";
import { measureVolume } from "./measure.ts";
import { fallbackSweep } from "./stale-sweep.ts";

/**
 * Before work starts (each jawan launch): free disk inline. `detached` (the minute tick) only starts the background
 * keeper, to do all of it. With capacity.diskKeep false nothing is deleted: low disk only alerts the inbox
 * (src/fleet/disk-alert.ts). Never throws: disk never stops work.
 */
export function keepDiskBeforeWork(mode: "inline" | "detached" = "inline"): string | null {
    let setting: boolean | string = true;
    try {
        setting = diskKeepSetting(loadMachine());
    } catch {
        // An unreadable config: the keeper below reports it and falls back to sweeping, as it always has.
    }
    if (typeof setting === "string") return `disk keeper: ${setting}: deleting nothing`;
    if (!setting) return diskAlertBeforeWork(mode, envDryRun());
    if (mode === "detached") return (envDryRun() ? null : liftDiskHoldWhenFree()) ?? keepDiskDetached(envDryRun());
    let report: KeepReport;
    try {
        report = keepDisk();
    } catch (error) {
        fallbackSweep(error, false, envDryRun());
        return `disk keeper failed: ${describe(error)}; swept stale artifacts instead (logs/disk.log)`;
    }
    if (!report.ran) return null;
    const paused = report.jobsPaused ? "; new jobs paused: only build folders in use are left (logs/disk.log)" : "";
    return `disk keeper: free ${gb(report.freeBeforeGB)} -> ${gb(report.freeAfterGB)} (${floorText(report)})${paused}`;
}

/**
 * Before a gate starts: null when it may, else why it may not. A gate builds for many minutes into a target the keeper
 * must then leave whole, so one started under the floor can run the disk to 0 (T3133). Under the floor it first runs
 * the keeper inline (unless capacity.diskKeep is off), then refuses while free disk is still under the floor, naming
 * what the keeper said and what it left in use. Free disk it cannot read starts the gate, as before. A dry run
 * (TOLI_DRY_RUN=1) runs no keeper and refuses nothing: it says through `say` what a real run would do.
 */
export function diskBeforeGate(say: (line: string) => void): string | null {
    const volume = measureVolume(paths.root());
    if (typeof volume === "string") {
        say(`disk: cannot read free disk (${volume}); starting the gate anyway`);
        return null;
    }
    let machine: Machine;
    try {
        machine = loadMachine();
    } catch (error) {
        say(`disk: cannot read the floor (${describe(error)}); starting the gate anyway`);
        return null;
    }
    const { floorGB } = machineFloor(machine, volume.totalGB);
    if (volume.freeGB >= floorGB) return null;
    if (envDryRun()) {
        say(
            `disk: dry run, starting the gate anyway: free ${gb(volume.freeGB)} is under the floor ${gb(floorGB)}, so ` +
                "a real run would run the disk keeper first and refuse the gate while free disk stays under the floor",
        );
        return null;
    }
    const setting = diskKeepSetting(machine);
    let freeGB = volume.freeGB;
    let keeper: string;
    if (setting !== true) {
        keeper = `the disk keeper is off (${typeof setting === "string" ? setting : "capacity.diskKeep false"})`;
    } else {
        say(
            `disk: free ${gb(volume.freeGB)} is under the floor ${gb(floorGB)}: running the disk keeper before the gate`,
        );
        try {
            const report = keepDisk();
            freeGB = report.freeAfterGB;
            const left = leftText(report.inUseLeft);
            const unchecked = leftText(uncheckedLeft(report));
            keeper = !report.ran
                ? `the disk keeper did not run: ${report.lines.at(-1) ?? "no reason given"}`
                : `the disk keeper freed ${gb(Math.max(0, freeGB - volume.freeGB))} (logs/disk.log)` +
                  (left === "" ? "" : `; build folders in use left: ${left}`) +
                  (unchecked === "" ? "" : `; left unchecked, kept whole: ${unchecked}`);
        } catch (error) {
            fallbackSweep(error, false, false);
            const after = measureVolume(paths.root());
            if (typeof after !== "string") freeGB = after.freeGB;
            keeper = `the disk keeper failed (${describe(error)}) and swept stale artifacts instead`;
        }
        if (freeGB >= floorGB) {
            say(`disk: free ${gb(volume.freeGB)} -> ${gb(freeGB)}, back at the floor; starting the gate`);
            return null;
        }
    }
    return (
        `free disk ${gb(freeGB)} is under the floor ${gb(floorGB)} (capacity.diskKeepGB), and a gate's build could ` +
        `fill it; ${keeper}. Free space (\`bin/toli disk keep --dry-run\` lists what can go), then run it again`
    );
}
