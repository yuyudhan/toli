import { join } from "node:path";
import type { Machine } from "../core/config.ts";
import { nextCronFire, parseCron } from "../core/cron.ts";
import { paths } from "../core/paths.ts";
import { stamp, writeTextAtomic } from "../core/util.ts";
import type { JobConfig, RunningRun } from "./jobs.ts";
import { tickLog } from "./tick-log.ts";

/**
 * Record each slot of `job`'s schedule after `since` and up to `at` that fell due while `running` was still in flight:
 * one record per slot (data/jobs/<job>/<slot>-skipped.md, quiet, so it never wakes anyone) and one tick-log line,
 * however many ticks see that slot. Such slots collapse into the one catch-up run after the run in flight ends.
 * Called under the job-state lock (dueJobs), which persists `running.skippedThrough`.
 */
export function recordSkippedSlots(job: JobConfig, running: RunningRun, since: Date, at: Date, machine: Machine): void {
    const cron = parseCron(job.cron);
    const recorded = running.skippedThrough === undefined ? null : new Date(running.skippedThrough);
    const after = recorded !== null && recorded.getTime() > since.getTime() ? recorded : since;
    for (
        let slot = nextCronFire(cron, after);
        slot !== null && slot.getTime() <= at.getTime();
        slot = nextCronFire(cron, slot)
    ) {
        const line = `tick ${slot.toISOString()}: skipped, run ${running.runId} in flight since ${running.startedAt}`;
        const header = [
            `# job ${job.name}: tick skipped`,
            "",
            `- job: ${job.name}`,
            `- machine: ${machine.name}`,
            `- slot: ${slot.toISOString()}`,
            `- in flight: ${running.runId} (since ${running.startedAt})`,
            "- status: skipped",
            "- quiet: yes",
        ].join("\n");
        writeTextAtomic(
            join(paths.jobResultsDir(job.name), `${stamp(slot)}-skipped.md`),
            `${header}\n\n${line}. Slots missed while a run is in flight collapse into one catch-up run after it ends.\n`,
        );
        tickLog(`job ${job.name}: ${line}`);
        running.skippedThrough = slot.toISOString();
    }
}
