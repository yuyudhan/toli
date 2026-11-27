// `bin/toli fleet check` (the other `fleet` subcommands: src/fleet/fleet-command.ts). The check is oversight that
// never pauses, away mode included: every reachable machine with no running jawan (no spawn run and no native
// subagent) while queued work (or an active task no live run works on) exists for a project cloned there is an idle
// machine, every active task with no live run on this machine or any reachable one is named, and so is every machine
// whose configured peer listener is down, and every machine others depend on that is low on battery. Most other
// machines unreachable the same way read as one network fault, not one fault per host. Each machine's own part is
// src/fleet/oversight-local.ts. `--wake` posts the findings as one inbox item (a `[toli wake]` for the lead); the
// coordinator's tick starts `fleet check --wake` every `oversight.fleetCheckMinutes` (default 60), so no job prompt
// can skip it. The same check runs the landing guard (src/fleet/landing.ts): work not in its project's integration
// branch is offered, verified or told once per tip and named until it lands; `--dry-run` only reads.
import { spawn as spawnChild } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Args } from "../core/args.ts";
import { bunCommand } from "../core/bun-argv.ts";
import {
    type FleetMachine,
    hasMachine,
    inboundOff,
    loadMachine,
    machineSettings,
    otherFleetMachines,
    remoteToliCommand,
    sshArgs,
} from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, readJson, runAsync, ToliError, withLock, writeJsonAtomic } from "../core/util.ts";
import { loadBacklog } from "../records/backlog.ts";
import { addInboxItem } from "../records/inbox.ts";
import { fleetStatus } from "./fleet-probe.ts";
import type { LandingReport } from "./landing.ts";
import { runLanding } from "./landing-act.ts";
import { landingSection, landingTitle } from "./landing-text.ts";
import { commonNetworkFault, type NetworkFaultGroup, networkFaultLine } from "./network-fault.ts";
import { type LocalOversight, localOversight, parseLocalOversight, type WaitingWork } from "./oversight-local.ts";
import type { FleetEntry } from "./resources.ts";

export const DEFAULT_FLEET_CHECK_MINUTES = 60;
const REMOTE_CONNECT_SECONDS = 10;
const REMOTE_CAP_MS = 30_000;

/** This CLI (not paths.toliBin(): TOLI_ROOT may point the data elsewhere, as in tests). */
const TOLI_SCRIPT = resolve(import.meta.dir, "..", "..", "bin", "toli");

/** `oversight.fleetCheckMinutes`: how often the coordinator's tick runs `fleet check --wake`. */
export function fleetCheckMinutes(): number {
    const raw = machineSettings().oversight?.fleetCheckMinutes;
    if (raw === undefined) return DEFAULT_FLEET_CHECK_MINUTES;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError("config/machine.json oversight.fleetCheckMinutes must be a positive number");
    return raw;
}

export type IdleMachine = { machine: string; waiting: WaitingWork[] };

export type FleetCheck = {
    at: string;
    /** Every fleet machine, this one included. */
    machines: number;
    /** More than half of `machines` are unreachable or unchecked: what the check found says nothing of the rest. */
    blind: boolean;
    /** Stale active tasks per machine whose backlog holds them. */
    stale: { machine: string; line: string; command: string }[];
    /** Buried work per machine (src/records/buried.ts): resume now, re-home, child closed. */
    buried: { machine: string; line: string; command: string }[];
    idle: IdleMachine[];
    /** Machines whose configured peer listener is down or stuck on a replaced runtime. */
    listeners: { machine: string; problem: string }[];
    /** Machines others depend on, discharging under their battery threshold: the alert's line for each. */
    battery: { machine: string; line: string }[];
    unreachable: { machine: string; reason: string }[];
    /** Most other machines unreachable the same way: one fault of the network here, not of each host. */
    networkFault: NetworkFaultGroup | null;
    /** Reachable machines whose own backlog could not be read (an older toli there). */
    unchecked: { machine: string; reason: string }[];
    /** The landing guard's findings; null when no machine has a project with an integration branch. */
    landing: LandingReport | null;
};

/**
 * `BLIND: N of M machines <what> (<names>)` when more than half of `machines` are among `missing`, else null: an
 * answer about the rest of the fleet is then no answer about the fleet.
 */
export function blindText(machines: number, missing: readonly { machine: string }[], what: string): string | null {
    if (missing.length * 2 <= machines) return null;
    return `BLIND: ${missing.length} of ${machines} machines ${what} (${missing.map((entry) => entry.machine).join(", ")})`;
}

/**
 * The findings: idle machines (reachable, no running jawan and no live agent) with waiting work for a project cloned
 * there, from this machine's backlog and the machine's own, every stale active task, and every configured peer
 * listener that is down. `reports` maps a machine to its own backlog's report, or the reason it could not be read.
 */
export function checkFleet(
    entries: FleetEntry[],
    reports: Map<string, LocalOversight | string>,
    at: Date = now(),
): FleetCheck {
    const self = entries.find((entry) => entry.local)?.machine ?? "";
    const own = reports.get(self);
    const shared = typeof own === "object" ? own.waiting : [];
    const check: FleetCheck = {
        at: at.toISOString(),
        machines: entries.length,
        blind: false,
        stale: [],
        buried: [],
        idle: [],
        listeners: [],
        battery: [],
        unreachable: [],
        networkFault: commonNetworkFault(entries),
        unchecked: [],
        landing: null,
    };
    for (const entry of entries) {
        if (!entry.reachable || entry.resources === null) {
            check.unreachable.push({ machine: entry.machine, reason: entry.reasons.join("; ") || "not reachable" });
            continue;
        }
        const report = reports.get(entry.machine);
        if (typeof report === "string") check.unchecked.push({ machine: entry.machine, reason: report });
        const mine = typeof report === "object" ? report : undefined;
        for (const stale of mine?.stale ?? []) check.stale.push({ machine: entry.machine, ...stale });
        for (const buried of mine?.buried ?? []) check.buried.push({ machine: entry.machine, ...buried });
        if (mine?.listener) check.listeners.push({ machine: entry.machine, problem: mine.listener });
        if (mine?.battery) check.battery.push({ machine: entry.machine, line: mine.battery });
        // Busy when any jawan runs (spawn runs and the native subagents a lead starts in its session: the queue's
        // jawansRunning, as `fleet queues` shows it; `activeRuns` alone misses the subagents) or any agent reports it
        // runs, tied to a task or not (`agentsLive`): a box with free slots is not idle (T3743).
        const queue = entry.resources.queue;
        if (entry.resources.activeRuns > 0 || (queue?.jawansRunning ?? 0) > 0 || (queue?.agentsLive ?? 0) > 0) continue;
        const clones = new Set(entry.resources.projects);
        const seen = new Set<string>();
        const waiting = [...shared, ...(entry.machine === self ? [] : (mine?.waiting ?? []))].filter((work) => {
            const key = `${work.id}:${work.project}`;
            if (!clones.has(work.project) || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        if (waiting.length > 0) check.idle.push({ machine: entry.machine, waiting });
    }
    check.blind = (check.unreachable.length + check.unchecked.length) * 2 > check.machines;
    return check;
}

/** Whether the check found anything the lead must act on: a blind check is one. */
export function needsAction(check: FleetCheck): boolean {
    return (
        check.blind ||
        check.stale.length > 0 ||
        check.buried.length > 0 ||
        check.idle.length > 0 ||
        check.listeners.length > 0 ||
        check.battery.length > 0 ||
        landingTitle(check.landing) !== ""
    );
}

/** Whether the check found work to dispatch or a listener down (not counting blindness or a low battery). */
function foundWork(check: FleetCheck): boolean {
    return check.stale.length > 0 || check.buried.length > 0 || check.idle.length > 0 || check.listeners.length > 0;
}

function listenersDown(check: FleetCheck): string {
    const count = check.listeners.length;
    return count === 0 ? "" : `, ${count} peer listener${count === 1 ? "" : "s"} down`;
}

function onBattery(check: FleetCheck): string {
    const count = check.battery.length;
    return `${count} machine${count === 1 ? "" : "s"} on battery`;
}

function buriedCount(check: FleetCheck): string {
    const count = check.buried.length;
    return count === 0 ? "" : `, ${count} buried-work line${count === 1 ? "" : "s"}`;
}

/**
 * The one batched message: blindness first, then machines on battery, stale tasks, idle machines, down listeners,
 * and what was not checked. A blind check is never "all clear".
 */
export function fleetCheckText(check: FleetCheck): string {
    const missing = [...check.unreachable, ...check.unchecked];
    const blind = check.blind ? `${blindText(check.machines, missing, "not checked")}, ` : "";
    const fault = check.networkFault === null ? [] : [networkFaultLine(check.networkFault)];
    const grouped = new Set(check.networkFault?.machines ?? []);
    const unreachable = check.unreachable.filter((entry) => !grouped.has(entry.machine));
    if (!needsAction(check)) {
        const notes = [
            ...fault,
            ...[...unreachable, ...check.unchecked].map((entry) => `${entry.machine} (${entry.reason})`),
        ];
        return `fleet check at ${check.at}: all clear, no idle machine has waiting work and no active task lacks a live run${notes.length === 0 ? "" : `; not checked: ${notes.join(", ")}`}`;
    }
    const found = foundWork(check);
    const lines = found
        ? [
              `fleet check at ${check.at}: ${blind}${check.stale.length} active task${check.stale.length === 1 ? "" : "s"} with no live run${buriedCount(check)}, ${check.idle.length} idle machine${check.idle.length === 1 ? "" : "s"} with waiting work${listenersDown(check)}${check.battery.length > 0 ? `, ${onBattery(check)}` : ""}`,
              "Lead: dispatch now (toli-dispatch skill), spreading the waiting work over the idle machines; away mode changes nothing here.",
          ]
        : check.blind
          ? [`fleet check at ${check.at}: ${blind}so no all clear: what they run is unknown`]
          : [
                `fleet check at ${check.at}: ${[check.battery.length > 0 ? onBattery(check) : "", landingTitle(check.landing)].filter((part) => part !== "").join(", ")}`,
            ];
    if (check.blind)
        lines.push(
            "Lead: find out why they cannot be reached (bin/toli fleet status; ssh, VPN, a machine asleep, swapping or overloaded) before trusting any fleet answer.",
        );
    if (check.battery.length > 0) {
        lines.push("", "On battery, discharging (plug in):");
        for (const entry of check.battery) lines.push(`- ${entry.line}`);
    }
    if (check.stale.length > 0) {
        lines.push("", "Active tasks with no live run:");
        for (const entry of check.stale) lines.push(`- [${entry.machine}] ${entry.line}`, `  ${entry.command}`);
    }
    if (check.buried.length > 0) {
        lines.push("", "Buried work (resume now, re-home, child closed):");
        for (const entry of check.buried) lines.push(`- [${entry.machine}] ${entry.line}`, `  ${entry.command}`);
    }
    if (check.idle.length > 0) {
        lines.push("", "Idle machines (no running jawan) with waiting work for their clones:");
        for (const entry of check.idle)
            lines.push(
                `- ${entry.machine}: ${entry.waiting.map((work) => `${work.id} (${work.project}, ${work.status}): ${work.title}`).join("; ")}`,
            );
    }
    if (check.listeners.length > 0) {
        lines.push(
            "",
            "Peer listeners configured but down (that machine's lead service restarts its listener within seconds, so one still down means its lead service is not running there; bin/toli doctor on it says why):",
        );
        for (const entry of check.listeners) lines.push(`- ${entry.machine}: ${entry.problem}`);
    }
    if (fault.length > 0 || unreachable.length > 0 || check.unchecked.length > 0) {
        lines.push("", "Not checked:");
        for (const line of fault) lines.push(`- ${line}`);
        for (const entry of unreachable) lines.push(`- ${entry.machine}: ${entry.reason}`);
        for (const entry of check.unchecked) lines.push(`- ${entry.machine}: its own backlog (${entry.reason})`);
    }
    if (check.landing !== null) lines.push(...landingSection(check.landing));
    return lines.join("\n");
}

/**
 * One machine's own backlog over ssh, or why it was not checked. A machine that takes no inbound ssh may still answer
 * its status over HTTPS (a paired peer), so fleet status counts it reachable; it is never ssh-ed into. `dryRun` asks
 * it not to fetch; an older toli that knows no `--dry-run` (and fetches nothing) is asked again without it.
 */
async function remoteReport(machine: FleetMachine, dryRun: boolean): Promise<LocalOversight | string> {
    if (inboundOff(machine)) return "pull-only, not checked";
    let args: string[];
    try {
        args = sshArgs(machine.ssh, REMOTE_CONNECT_SECONDS);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    const ask = (command: string) =>
        runAsync([...args, remoteToliCommand(machine.root, command)], { timeoutMs: REMOTE_CAP_MS });
    let result = await ask(`fleet check --local --json${dryRun ? " --dry-run" : ""}`);
    if (dryRun && result.code !== 0 && result.stderr.includes("--dry-run"))
        result = await ask("fleet check --local --json");
    if (result.timedOut) return `no answer from ${machine.ssh} within ${REMOTE_CAP_MS / 1000}s`;
    if (result.code !== 0)
        return `ssh ${machine.ssh} exited ${result.code}: ${(result.stderr || result.stdout).trim().split("\n")[0] ?? ""}`;
    try {
        return parseLocalOversight(result.stdout);
    } catch (error) {
        return `bad fleet check output: ${error instanceof Error ? error.message : String(error)}`;
    }
}

/**
 * Probe the fleet and every reachable machine's own backlog, and check them; the landing guard acts (fetches, talks,
 * delegates, records) unless `dryRun`.
 */
export async function runFleetCheck(at: Date = now(), dryRun = false): Promise<FleetCheck> {
    const entries = await fleetStatus();
    const reachable = new Set(entries.filter((entry) => entry.reachable).map((entry) => entry.machine));
    const remotes = otherFleetMachines().filter((machine) => reachable.has(machine.name));
    const reports = new Map<string, LocalOversight | string>();
    const self = entries.find((entry) => entry.local)?.machine;
    if (self !== undefined) reports.set(self, localOversight(loadBacklog().tasks, at, !dryRun));
    const remote = await Promise.all(remotes.map((machine) => remoteReport(machine, dryRun)));
    remotes.forEach((machine, index) => {
        reports.set(machine.name, remote[index] ?? "no report");
    });
    const check = checkFleet(entries, reports, at);
    check.landing = await runLanding(entries, reports, at, !dryRun);
    return check;
}

/** Post the findings as one inbox item when the lead must act; returns the item's path, else null. */
export function postFleetCheck(check: FleetCheck): string | null {
    if (!needsAction(check)) return null;
    const findings = `${check.stale.length} stale task${check.stale.length === 1 ? "" : "s"}${buriedCount(check)}, ${check.idle.length} idle machine${check.idle.length === 1 ? "" : "s"} with waiting work${listenersDown(check)}`;
    const missing = check.unreachable.length + check.unchecked.length;
    const blind = check.blind ? `BLIND, ${missing} of ${check.machines} machines not checked` : "";
    const battery = check.battery.length > 0 ? onBattery(check) : "";
    const landing = landingTitle(check.landing);
    const title = [blind, foundWork(check) ? findings : "", battery, landing].filter((part) => part !== "").join("; ");
    return addInboxItem(hasMachine() ? loadMachine().name : "toli", `fleet check: ${title}`, fleetCheckText(check));
}

type FleetCheckState = { lastStarted?: string };

/**
 * Claim a due fleet check under a lock (the last start is at least `fleetCheckMinutes` ago), so two ticks never
 * start two. Coordinators only: workers' backlogs are read through the coordinator's check.
 */
function claimFleetCheck(at: Date): boolean {
    if (!hasMachine() || loadMachine().role !== "coordinator") return false;
    const intervalMs = fleetCheckMinutes() * 60_000;
    return withLock(paths.lock("fleet-check"), () => {
        const state = readJson<FleetCheckState>(paths.fleetCheckState(), {});
        const last = state.lastStarted === undefined ? Number.NaN : Date.parse(state.lastStarted);
        if (Number.isFinite(last) && at.getTime() - last < intervalMs) return false;
        writeJsonAtomic(paths.fleetCheckState(), { lastStarted: at.toISOString() });
        return true;
    });
}

/**
 * Called by the coordinator's tick: when a fleet check is due, run it. With other fleet machines it goes over ssh,
 * so it starts detached (`bin/toli fleet check --wake`, output in logs/fleet-check.log) and the tick never waits on
 * the network; a lone machine is checked in-process. Returns the log line, or null when none is due.
 */
export async function runDueFleetCheck(at: Date = now()): Promise<string | null> {
    if (!claimFleetCheck(at)) return null;
    if (otherFleetMachines().length === 0) {
        const posted = postFleetCheck(await runFleetCheck(at));
        return `fleet check: ${posted === null ? "all clear" : `posted ${relative(paths.root(), posted)}`}`;
    }
    mkdirSync(paths.logsDir(), { recursive: true });
    const log = openSync(paths.fleetCheckLog(), "a");
    try {
        writeSync(log, `${at.toISOString()} fleet check started by the tick\n`);
        const child = spawnChild(...bunCommand([TOLI_SCRIPT, "fleet", "check", "--wake"]), {
            cwd: paths.root(),
            detached: true,
            stdio: ["ignore", log, log],
            env: process.env,
        });
        child.unref();
        return `fleet check: started in the background (pid ${child.pid ?? "unknown"}, log ${paths.fleetCheckLog()})`;
    } finally {
        closeSync(log);
    }
}

export async function checkCommand(argv: string[]): Promise<void> {
    const args = new Args(argv, { booleans: ["json", "wake", "local", "dry-run"] });
    args.maxPositional(0);
    if (args.bool("local")) {
        if (args.bool("wake")) throw new ToliError("--local reports this machine's backlog only; it never posts");
        const report = localOversight(loadBacklog().tasks, now(), !args.bool("dry-run"));
        if (args.bool("json")) printJson(report);
        else
            out(
                [
                    ...report.stale.map((entry) => entry.line),
                    ...(report.battery === null ? [] : [report.battery]),
                    `${report.waiting.length} waiting`,
                    ...(report.landing
                        ? [
                              `landing: ${report.landing.local.length} local-only, ${report.landing.files.length} parked files, ${report.landing.branches.reduce((sum, scan) => sum + scan.branches.length, 0)} remote branches not landed`,
                          ]
                        : []),
                ].join("\n"),
            );
        return;
    }
    const dryRun = args.bool("dry-run");
    if (dryRun && args.bool("wake"))
        throw new ToliError("--dry-run only reads: it never posts, so it does not go with --wake");
    const check = await runFleetCheck(now(), dryRun);
    const posted = args.bool("wake") ? postFleetCheck(check) : null;
    if (args.bool("json")) printJson({ ...check, posted });
    else {
        out(fleetCheckText(check));
        if (posted !== null) out(`wake posted: ${relative(paths.root(), posted)}`);
    }
}
