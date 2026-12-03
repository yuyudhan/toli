// The disk keeper's sweeps of one `target/` in step 1 (src/fleet/disk.ts): stale artifacts of an idle target, the trim
// of a held checkout's target between its builds (stale-sweep.ts), and the sweep of a target a live build holds
// (live-sweep.ts), each said in the keeper's lines with what it freed.
import type { Machine } from "../core/config.ts";
import { describe, GIB, pauseHold } from "./disk-state.ts";
import { DEFAULT_DISK_LIVE_SWEEP_MINUTES, diskLiveSweepMinutes, sweepUnderLiveBuild } from "./live-sweep.ts";
import { DEFAULT_DISK_SWEEP_STALE_MINUTES, diskSweepStaleMinutes } from "./resources.ts";
import { hasStaleArtifacts, type SweepResult, sweepLine, sweepStaleArtifacts } from "./stale-sweep.ts";
import type { SweepScope } from "./sweep-age.ts";
import { LIVE_PROBES } from "./target-use.ts";

/** The keeper step of a held checkout's target trimmed between its builds. */
export const HELD_TRIM_STEP = "step 1: trim of a held checkout's target between its builds";

/** The keeper step of a target a live build holds, swept of what that build cannot be using. */
export const LIVE_SWEEP_STEP = "step 1: stale artifacts of a target a live build holds";

/** What the keeper's step-1 sweep reports into: its dry run, container mounts, simulated GB, log and lines. */
export type KeeperSweepHooks = {
    dryRun: boolean;
    mounted: (path: string) => boolean;
    simulate: (gb: number) => void;
    opened: () => void;
    say: (line: string) => void;
};

/**
 * The keeper's sweep of one target, at the machine's `capacity.diskSweepStaleMinutes` and
 * `capacity.diskLiveSweepMinutes` (the defaults, said once, when invalid): `stale` before any whole target goes,
 * `trim` for a held checkout's target between its builds, `live` for any other target, which it sweeps only when a
 * live build holds it. Only a target with something to sweep is checked for use (a container mount, cargo's locks,
 * processes). One in use stays whole, silent for `stale` since its wipe says why; for `trim` and `live` a live build
 * holding it gets it swept of what that build cannot be using (live-sweep.ts), and a `trim` it otherwise leaves whole
 * is said. Honours state/disk-keep.pause.
 */
export function keeperSweep(
    machine: Machine,
    hooks: KeeperSweepHooks,
): (target: string, step: string, scope?: SweepScope | "live") => void {
    let minutes = DEFAULT_DISK_SWEEP_STALE_MINUTES;
    try {
        minutes = diskSweepStaleMinutes(machine);
    } catch (error) {
        hooks.say(`${describe(error)}: sweeping what was unused for the default ${minutes} min`);
    }
    let liveMinutes = DEFAULT_DISK_LIVE_SWEEP_MINUTES;
    try {
        liveMinutes = diskLiveSweepMinutes(machine);
    } catch (error) {
        hooks.say(`${describe(error)}: sweeping under a live build what was unused for the default ${liveMinutes} min`);
    }
    const report = (target: string, swept: SweepResult, step: string): void => {
        if (hooks.dryRun) hooks.simulate(swept.bytes / GIB);
        else if (swept.artifacts > 0) hooks.opened();
        hooks.say(`${sweepLine(target, swept, hooks.dryRun)} (${step})`);
    };
    return (target, step, scope = "stale") => {
        if (!hasStaleArtifacts(target, minutes, scope === "live" ? "trim" : scope) || hooks.mounted(target)) return;
        const swept =
            scope === "live" ? null : sweepStaleArtifacts(target, minutes, hooks.dryRun, LIVE_PROBES, pauseHold, scope);
        if (swept !== null && swept.kept === undefined) {
            if (swept.artifacts > 0 || swept.failed.length > 0) report(target, swept, step);
            return;
        }
        if (scope === "stale") return;
        const live = sweepUnderLiveBuild(target, liveMinutes, hooks.dryRun, { holdOff: pauseHold });
        if (live !== null) report(target, live, LIVE_SWEEP_STEP);
        else if (swept !== null) report(target, swept, step);
    };
}
