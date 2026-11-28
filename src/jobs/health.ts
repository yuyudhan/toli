// The job-health sweep, shown by doctor (src/setup/machine-checks.ts) and the digest (src/records/digest.ts): a job
// whose next run passed with no run record (overdue), paused jobs with since when, and jobs that will not run or went
// away, each with its reason (missing). Times are this machine's local time, the zone cron schedules are read in.
import { fleetMachine, loadMachine } from "../core/config.ts";
import { localTime, parseCron } from "../core/cron.ts";
import { now } from "../core/util.ts";
import { jobsPause } from "../fleet/dispatch-pause.ts";
import { brokerText, brokerWait } from "../harness/broker.ts";
import { BUILTIN_PROJECT } from "../projects/builtin.ts";
import { loadProjects } from "../projects/projects.ts";
import { type JobConfig, loadJobState, loadJobs } from "./jobs.ts";
import { limitPauseFor } from "./limit-pause.ts";
import { nextRunAt, OVERDUE_GRACE_MS } from "./window.ts";

/** A job for this machine whose window passed (beyond the grace) with no run recorded since its last one. */
export type OverdueJob = {
    name: string;
    /** The window it missed (ISO). */
    dueAt: string;
    /** Its last run (ISO), or null when it never ran. */
    lastRun: string | null;
    /** When it was added (ISO). */
    addedAt: string;
    /** What holds new jobs here now (a disk hold, a dispatch pause, its model's limit), or null when nothing does. */
    held: string | null;
};

/** A paused job; `since` is null for one paused before toli recorded when. */
export type PausedJob = { name: string; since: string | null };

/** A job that will not run here, or that went away, and why; `removed`: taken out with `job remove`. */
export type MissingJob = { name: string; reason: string; removed: boolean };

export type JobHealth = { overdue: OverdueJob[]; paused: PausedJob[]; missing: MissingJob[] };

/** One finding of the sweep as doctor and the digest print it: `<name>: <text>`. */
export type JobHealthItem = { kind: "overdue" | "paused" | "missing"; name: string; text: string; warn: boolean };

/** How long a job removed with `job remove` stays listed as missing. */
const REMOVAL_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** Why a registered job will not run (where it should), or null when nothing stops it. */
function missingReason(job: JobConfig, here: string, projects: ReadonlySet<string>): string | null {
    try {
        parseCron(job.cron);
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return `its cron "${job.cron}" does not parse (${why}): it never runs`;
    }
    if (job.machine !== undefined && job.machine !== here) {
        try {
            fleetMachine(job.machine);
        } catch {
            return `pinned to machine "${job.machine}", which is not this machine, in config/fleet.json, or a paired peer: it runs nowhere`;
        }
        return null;
    }
    if (job.project !== undefined && !projects.has(job.project))
        return `its project "${job.project}" is not registered here (bin/toli project list): its runs have no clone to work in`;
    return null;
}

/** What keeps `job` from starting at `at`, or null. */
function heldBy(job: JobConfig, at: Date): string | null {
    const pause = jobsPause();
    if (pause !== null) return pause.text;
    const broker = brokerWait(at);
    if (broker !== null) return brokerText(broker, at);
    const limit = limitPauseFor(job, at);
    return limit === null ? null : `its model's limit resets ${localTime(new Date(limit.until))}`;
}

/** The sweep of this machine's jobs at `at`. */
export function jobHealth(at: Date = now()): JobHealth {
    const here = loadMachine().name;
    const jobs = loadJobs();
    const state = loadJobState();
    const projects = new Set([BUILTIN_PROJECT, ...loadProjects().map((project) => project.name)]);
    const health: JobHealth = { overdue: [], paused: [], missing: [] };
    for (const job of jobs) {
        const reason = missingReason(job, here, projects);
        if (reason !== null) {
            health.missing.push({ name: job.name, reason, removed: false });
            continue;
        }
        if (!job.enabled) {
            health.paused.push({ name: job.name, since: job.pausedAt ?? null });
            continue;
        }
        const jobState = state[job.name];
        if ((job.machine !== undefined && job.machine !== here) || jobState?.running) continue;
        const next = nextRunAt(job, jobState, at);
        if (next === null || next.getTime() + OVERDUE_GRACE_MS > at.getTime()) continue;
        health.overdue.push({
            name: job.name,
            dueAt: next.toISOString(),
            lastRun: jobState?.lastRun ?? null,
            addedAt: job.createdAt,
            held: heldBy(job, at),
        });
    }
    const registered = new Set(jobs.map((job) => job.name));
    for (const [name, jobState] of Object.entries(state)) {
        if (registered.has(name)) continue;
        if (jobState.removedAt === undefined) {
            const last =
                jobState.lastRun === undefined ? "never ran" : `last run ${localTime(new Date(jobState.lastRun))}`;
            health.missing.push({
                name,
                reason: `in state/jobs.json (${last}) but not in config/jobs.json, and never removed with bin/toli job remove: the jobs file was edited or replaced`,
                removed: false,
            });
        } else if (at.getTime() - new Date(jobState.removedAt).getTime() < REMOVAL_SHOWN_MS)
            health.missing.push({
                name,
                reason: `removed ${localTime(new Date(jobState.removedAt))} with bin/toli job remove`,
                removed: true,
            });
    }
    return health;
}

/** The sweep's findings in order (overdue, paused, missing); `warn` marks what needs a look. */
export function jobHealthItems(health: JobHealth): JobHealthItem[] {
    return [
        ...health.overdue.map((job): JobHealthItem => {
            const since =
                job.lastRun === null
                    ? `it was added ${localTime(new Date(job.addedAt))}`
                    : localTime(new Date(job.lastRun));
            const held = job.held === null ? "" : `; held: ${job.held}`;
            return {
                kind: "overdue",
                name: job.name,
                text: `due ${localTime(new Date(job.dueAt))}, no run since ${since}${held}`,
                warn: true,
            };
        }),
        ...health.paused.map(
            (job): JobHealthItem => ({
                kind: "paused",
                name: job.name,
                text: `since ${job.since === null ? "an unknown time (paused before toli recorded it)" : localTime(new Date(job.since))}`,
                warn: false,
            }),
        ),
        ...health.missing.map(
            (job): JobHealthItem => ({ kind: "missing", name: job.name, text: job.reason, warn: !job.removed }),
        ),
    ];
}
