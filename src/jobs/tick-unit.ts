// The tick's systemd user units by name, and the one tick still running in its service (schedule install and doctor
// name it, with the command that ends a hung one: T703).
import { run } from "../core/util.ts";
import { parseSystemctlShow, type Runner, type SystemdUnit, systemctl } from "./os-scheduler.ts";

/** The tick's systemd user units: `toli-tick.service` run by `toli-tick.timer`. */
export const TICK_UNIT = "toli-tick";

/**
 * The tick service while a tick still runs in it: `activating`, as a Type=oneshot unit stays until its ExecStart
 * exits. The timer starts no other tick meanwhile, so a tick that never exits stops them all. Null when no tick runs
 * now, or systemctl cannot say.
 */
export function runningTick(runner: Runner = run): SystemdUnit | null {
    const shown = runner(
        systemctl("show", `${TICK_UNIT}.service`, "--property=ActiveState,MainPID,ExecMainStartTimestamp"),
    );
    if (shown.code !== 0) return null;
    const unit = parseSystemctlShow(shown.stdout);
    return unit.activeState === "activating" ? unit : null;
}

/** What a tick still running in the tick service means and the command that ends it; doctor and install say it. */
export function runningTickText(unit: SystemdUnit): string {
    const started = unit.startedAt === null ? "earlier" : `at ${unit.startedAt}`;
    const pid = unit.mainPid === null ? "" : `, pid ${unit.mainPid}`;
    return (
        `${TICK_UNIT}.service is still running the tick it started ${started}${pid}, and its timer starts no other ` +
        "tick until that one exits: if logs/tick.log shows it waits on no job run, it is hung, and " +
        `${systemctl("stop", `${TICK_UNIT}.service`).join(" ")} ends it (the timer starts a fresh tick within a minute)`
    );
}
