import { nextCronFire, parseCron } from "../core/cron.ts";
import type { JobConfig, JobState } from "./jobs.ts";

/** How long past its window a job may still wait for the tick before the health sweep calls it overdue. */
export const OVERDUE_GRACE_MS = 10 * 60 * 1000;

/**
 * Where a job's schedule window starts: its last run (or creation), but never before its current cron was first seen,
 * so the slots of an edited cron that fell between the last run and the edit never read as missed. A cron the state
 * has not recorded yet counts as first seen at `at`.
 */
export function windowStart(job: JobConfig, jobState: JobState | undefined, at: Date): Date {
    const since = new Date(jobState?.lastRun ?? job.createdAt);
    const seenAt = jobState?.cron === job.cron ? jobState.cronSeenAt : at.toISOString();
    if (seenAt === undefined) return since;
    const seen = new Date(seenAt);
    return seen > since ? seen : since;
}

/** Record the job's current cron in its state; a changed (or not yet recorded) one is first seen at `at`. */
export function noteCron(job: JobConfig, jobState: JobState, at: Date): void {
    if (jobState.cron === job.cron) return;
    jobState.cron = job.cron;
    jobState.cronSeenAt = at.toISOString();
}

/**
 * When an active job next runs: its schedule's first window after its last run (or its creation, or its cron's last
 * change), in local time. Null for a paused job and for a schedule with no window within a year; a cron that does not
 * parse throws.
 */
export function nextRunAt(job: JobConfig, jobState: JobState | undefined, at: Date): Date | null {
    if (!job.enabled) return null;
    return nextCronFire(parseCron(job.cron), windowStart(job, jobState, at));
}
