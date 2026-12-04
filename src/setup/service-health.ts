// The lead service's and the tick's health (doctor, the end of `upgrade` and `setup status`; docs/sardars.md, docs/jobs.md):
// a lead service that is installed but not running, or ran again after a non-zero exit, and a tick the scheduler has
// not started for `tick.staleMinutes`. launchd keeps restarting a job it cannot start (exit 126: macOS folder
// protection refuses it the toli checkout), so "installed and loaded" alone said OK while nothing ran. The platform
// probes take a runner, so tests feed them launchctl and systemctl output.
import { machineSettings } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, run, ToliError, writeJsonAtomic } from "../core/util.ts";
import { LEAD_LABEL, LEAD_UNIT, leadServiceStatus } from "../fleet/lead-service.ts";
import { launchdService } from "../jobs/launchd.ts";
import { bunPath, parseSystemctlShow, type Runner, type Scheduler, systemctl } from "../jobs/os-scheduler.ts";
import { scheduleStatus, LABEL as TICK_LABEL } from "../jobs/schedule.ts";
import { runningTick, runningTickText } from "../jobs/tick-unit.ts";
import type { Check } from "./doctor.ts";

const DEFAULT_TICK_STALE_MINUTES = 10;
/** launchd's exit status for a program it could not start: on macOS, folder protection refusing it the checkout. */
const EXIT_NOT_PERMITTED = 126;

/**
 * A launchd job's state (`running`, `not running`, `spawn scheduled`, ...), last exit code and the pid of its running
 * process, from `launchctl print`.
 */
export type LaunchdJob = { state: string | null; lastExit: number | null; pid: number | null };

export function parseLaunchctlPrint(text: string): LaunchdJob {
    const field = (key: string): string | null =>
        new RegExp(`^\\s*${key} = (.+)$`, "m").exec(text)?.[1]?.trim() ?? null;
    // `126: Operation not permitted`, `0`, or `(never exited)` before the first exit.
    const exit = /^-?\d+/.exec(field("last exit code") ?? "")?.[0];
    const pid = /^\d+$/.exec(field("pid") ?? "")?.[0];
    return {
        state: field("state"),
        lastExit: exit === undefined ? null : Number(exit),
        pid: pid === undefined ? null : Number(pid),
    };
}

/**
 * What a tick launchd still runs means and the command that ends it: launchd starts no other instance of a job while
 * one runs, so a tick that never exits stops them all. A LaunchDaemon's tick is ended as root.
 */
function runningLaunchdTickText(job: LaunchdJob): string {
    const service = launchdService(TICK_LABEL);
    const kill = `${service.startsWith("system/") ? "sudo -n " : ""}launchctl kill SIGTERM ${service}`;
    const pid = job.pid === null ? "" : `, pid ${job.pid}`;
    return (
        `launchd is still running the tick ${TICK_LABEL} started${pid}, and starts no other tick until that one exits: ` +
        `if logs/tick.log shows it waits on no job run, it is hung, and ${kill} ends it (launchd starts a fresh tick ` +
        "within a minute)"
    );
}

/** What to do about a launchd job that last exited 126, then `reinstall` (the command that loads it again). */
function folderProtectionFix(reinstall: string): string {
    return (
        "exit 126 is macOS folder protection refusing launchd access to the toli checkout (Desktop, Documents, " +
        `Downloads or iCloud Drive): give ${bunPath()} Full Disk Access (System Settings > Privacy & Security > Full ` +
        `Disk Access), or move the checkout out of those folders, then run ${reinstall}`
    );
}

/** The lead service as installed: its scheduler, whether its plist, unit or crontab line is there, and where. */
export type InstalledService = { scheduler: Scheduler; installed: boolean; detail: string };

/**
 * The lead service's health, or null when there is nothing to probe (not installed, or a crontab line, which has no
 * process between its runs). launchd: `launchctl print`; systemd: `systemctl --user show`. Installed but not running
 * fails, naming the exit status and its fix; running again after a non-zero exit only warns.
 */
export function leadHealthCheck(service: InstalledService, runner: Runner = run): Check | null {
    if (!service.installed) return null;
    const reinstall = "bin/toli lead install";
    if (service.scheduler === "launchd") {
        const printed = runner(["launchctl", "print", launchdService(LEAD_LABEL)]);
        if (printed.code !== 0)
            return {
                level: "fail",
                name: "lead",
                detail: `launchd lead service installed (${service.detail}) but not loaded: run ${reinstall}`,
            };
        const job = parseLaunchctlPrint(printed.stdout);
        const fix =
            job.lastExit === EXIT_NOT_PERMITTED
                ? folderProtectionFix(reinstall)
                : `see ${paths.leadLog()}, then run ${reinstall}`;
        if (job.state !== "running") {
            const exit = job.lastExit === null ? "" : `, last exit code ${job.lastExit}`;
            return {
                level: "fail",
                name: "lead",
                detail: `launchd lead service installed but not running (${job.state ?? "no state"})${exit}: ${fix}`,
            };
        }
        if (job.lastExit !== null && job.lastExit !== 0)
            return {
                level: "warn",
                name: "lead",
                detail: `launchd lead service installed and running, but its last run exited ${job.lastExit}: ${fix}`,
            };
        return { level: "ok", name: "lead", detail: "launchd lead service installed and running" };
    }
    if (service.scheduler === "systemd") {
        const shown = runner(systemctl("show", LEAD_UNIT, "--property=ActiveState,SubState,Result,ExecMainStatus"));
        if (shown.code !== 0)
            return {
                level: "fail",
                name: "lead",
                detail: `systemd lead service installed (${service.detail}) but systemctl --user show ${LEAD_UNIT} exited ${shown.code}: ${(shown.stderr || shown.stdout).trim() || "no output"}`,
            };
        const unit = parseSystemctlShow(shown.stdout);
        if (unit.activeState === "active" && unit.subState === "running")
            return { level: "ok", name: "lead", detail: "systemd lead service installed and running" };
        return {
            level: "fail",
            name: "lead",
            detail:
                `systemd lead service installed but not running (${unit.activeState ?? "?"}/${unit.subState ?? "?"}), ` +
                `result ${unit.result ?? "?"}, exit status ${unit.execMainStatus ?? "?"}: see ${paths.leadLog()} and ` +
                `journalctl --user -u ${LEAD_UNIT}, then systemctl --user restart ${LEAD_UNIT} (${reinstall})`,
        };
    }
    return null;
}

/** `tick.staleMinutes` in config/machine.json: a positive number of minutes, else the default 10. */
export function tickStaleMinutes(): number {
    const raw: unknown = machineSettings().tick?.staleMinutes;
    if (raw === undefined) return DEFAULT_TICK_STALE_MINUTES;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError("config/machine.json tick.staleMinutes must be a positive number");
    return raw;
}

/** Record that the scheduler started a tick now (state/tick-last.json), before the tick does anything else. */
export function recordTick(): void {
    writeJsonAtomic(paths.tickLast(), { at: now().toISOString(), pid: process.pid });
}

/** When the scheduler last started a tick, or null before the first one recorded. */
export function lastTickAt(): string | null {
    const at: unknown = readJson<{ at?: unknown }>(paths.tickLast(), {}).at;
    return typeof at === "string" ? at : null;
}

/**
 * The tick's age, or null when no tick is installed. A tick last started more than `staleMinutes` before `at` (or
 * never, by an unparsable record) fails; installed with none recorded yet warns. A stale tick's job is probed: on
 * launchd for exit 126 (folder protection), which the fix then names, and on launchd and systemd for a tick still
 * running there (systemd: `activating`), which holds the scheduler: the fix then names that tick and the command that
 * ends it.
 */
export function tickAgeCheck(
    tick: { scheduler: Scheduler; installed: boolean },
    lastAt: string | null,
    at: Date,
    staleMinutes: number,
    runner: Runner = run,
): Check | null {
    if (!tick.installed) return null;
    if (lastAt === null)
        return {
            level: "warn",
            name: "tick",
            detail: `no tick recorded yet in ${paths.tickLast()}: the scheduler starts one every minute; if none comes, see ${paths.tickLog()} and run bin/toli schedule install`,
        };
    const minutes = Math.floor((at.getTime() - Date.parse(lastAt)) / 60_000);
    if (minutes <= staleMinutes)
        return { level: "ok", name: "tick", detail: `last tick ${lastAt} (${minutes} min ago)` };
    const age = Number.isNaN(minutes) ? "unreadable" : `${minutes} min ago`;
    let fix = "the scheduler stopped starting it; see logs/tick.log, then run bin/toli schedule install";
    if (tick.scheduler === "launchd") {
        const printed = runner(["launchctl", "print", launchdService(TICK_LABEL)]);
        const job = printed.code === 0 ? parseLaunchctlPrint(printed.stdout) : null;
        if (job?.lastExit === EXIT_NOT_PERMITTED)
            fix = `launchd's tick job last exit code 126: ${folderProtectionFix("bin/toli schedule install")}`;
        else if (job?.state === "running") fix = runningLaunchdTickText(job);
    }
    if (tick.scheduler === "systemd") {
        const running = runningTick(runner);
        if (running !== null) fix = runningTickText(running);
    }
    return {
        level: "fail",
        name: "tick",
        detail: `last tick ${lastAt}, ${age} (over tick.staleMinutes ${staleMinutes}): ${fix}`,
    };
}

/** The lead service's and the tick's checks on this machine, probed live. */
export function serviceHealthChecks(runner: Runner = run): Check[] {
    const lead = leadHealthCheck(leadServiceStatus(), runner);
    const tick = tickAgeCheck(scheduleStatus(), lastTickAt(), now(), tickStaleMinutes(), runner);
    return [lead, tick].filter((check) => check !== null);
}

/** `<name>: <detail>` of each check that is not ok, for `upgrade` and `setup status`; a probe that throws is one. */
export function serviceHealthWarnings(runner: Runner = run): string[] {
    try {
        return serviceHealthChecks(runner)
            .filter((check) => check.level !== "ok")
            .map((check) => `${check.name}: ${check.detail}`);
    } catch (error) {
        return [`service health: ${error instanceof Error ? error.message : String(error)}`];
    }
}
