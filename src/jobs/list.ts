// `toli job list`: every job with its state and next run (docs/jobs.md).
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine } from "../core/config.ts";
import { localTime, localTimeZone } from "../core/cron.ts";
import { now, out, printJson } from "../core/util.ts";
import { type JobConfig, type JobState, loadJobState, loadJobs } from "./jobs.ts";
import { nextRunAt, OVERDUE_GRACE_MS } from "./window.ts";

/** A job's next run as `job list` shows it: local time and zone, `(overdue)` once past the grace, or why none. */
function nextRunText(job: JobConfig, jobState: JobState | undefined, here: string | null, at: Date): string {
    if (job.machine && here !== null && job.machine !== here) return `next=on ${job.machine}`;
    if (jobState?.retryDue && !jobState.running) return "next=now (retry of a timed-out run)";
    let next: Date | null;
    try {
        next = nextRunAt(job, jobState, at);
    } catch (error) {
        return `next=none (${error instanceof Error ? error.message : String(error)})`;
    }
    if (next === null) return "next=none within a year";
    const overdue = !jobState?.running && next.getTime() + OVERDUE_GRACE_MS <= at.getTime();
    return `next=${localTime(next)}${overdue ? " (overdue)" : ""}`;
}

export function list(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(0);
    const state = loadJobState();
    const here = hasMachine() ? loadMachine().name : null;
    const at = now();
    const jobs = loadJobs();
    if (args.bool("json")) {
        const timeZone = localTimeZone();
        printJson(
            jobs.map((job) => {
                const jobState = state[job.name];
                const elsewhere = job.machine !== undefined && here !== null && job.machine !== here;
                let next: Date | null = null;
                if (!elsewhere)
                    try {
                        next = nextRunAt(job, jobState, at);
                    } catch {
                        // A cron that does not parse has no next run; the text listing and the sweep say why.
                    }
                return { ...job, state: jobState ?? {}, nextRun: next?.toISOString() ?? null, timeZone };
            }),
        );
        return;
    }
    if (jobs.length === 0) {
        out("no jobs");
        return;
    }
    for (const job of jobs) {
        const jobState = state[job.name] ?? {};
        const paused = job.pausedAt === undefined ? "paused" : `paused since ${localTime(new Date(job.pausedAt))}`;
        const parts = [
            job.name,
            job.enabled ? "active" : paused,
            job.cron,
            job.enabled ? nextRunText(job, jobState, here, at) : "",
            job.tier ? `${job.shape} tier=${job.tier}` : job.shape,
            job.project ? `project=${job.project}` : "",
            job.machine ? `machine=${job.machine}` : "",
            job.maxMinutes === undefined ? "" : `deadline=${job.maxMinutes === null ? "none" : `${job.maxMinutes}m`}`,
            job.thinking === undefined ? "" : `thinking=${job.thinking}`,
            jobState.running ? `running since ${jobState.running.startedAt}` : "",
            jobState.lastStatus ? `last=${jobState.lastStatus} ${jobState.lastFinished ?? ""}` : "",
        ];
        out(parts.filter((part) => part !== "").join("\t"));
    }
}
