/**
 * Set on the omp of a scheduled job's headless run (src/jobs/headless.ts) to `<job> <runId>`: nobody watches that run,
 * and src/jobs/run-guard.ts refuses it what its prompt forbids. Kept apart so the jawan environment drops it without
 * loading the backlog.
 */
export const JOB_RUN_ENV = "TOLI_JOB_RUN";
