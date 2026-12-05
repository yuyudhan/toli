import { readFileSync, utimesSync } from "node:fs";
import { Args } from "../core/args.ts";
import { loadMachine, type Machine } from "../core/config.ts";
import { cronFiredBetween, parseCron } from "../core/cron.ts";
import { paths } from "../core/paths.ts";
import {
    now,
    out,
    printJson,
    readJson,
    readStdin,
    requireName,
    stamp,
    ToliError,
    withLock,
    writeJsonAtomic,
    writeTextAtomic,
} from "../core/util.ts";
import { currentStop } from "../fleet/full.ts";
import { type AuthFailure, authFailure } from "../harness/auth-output.ts";
import { parseOptionalTier, type Tier } from "../harness/models.ts";
import { parseOptionalThinking, type ThinkingLevel } from "../harness/omp-args.ts";
import { requireKnownProject } from "../projects/builtin.ts";
import { list } from "./list.ts";
import { deliverOutbox, queueOutbox } from "./outbox.ts";
import { buildPrompt } from "./prompt.ts";
import { forwardedResult } from "./result-fit.ts";
import { newResultPath, resultSubcommands } from "./results.ts";
import { recordSkippedSlots } from "./skipped.ts";
import { noteCron, windowStart } from "./window.ts";

export type JobShape = "scout" | "ship";
export type Via = "session" | "headless";
/**
 * A run's recorded status; `timed-out`: a headless run stopped at its job's deadline (`maxMinutes`); `unfinished`: a
 * headless run that exited 0 without `job finish` and whose final message states no verdict (src/jobs/verdict.ts);
 * `failed: auth`: a run that stopped on a broken login (src/harness/auth-output.ts), its result naming the fix.
 */
export type RunStatus = "ok" | "failed" | "timed-out" | "unfinished" | "failed: auth";

export type JobConfig = {
    name: string;
    cron: string;
    prompt: string;
    project?: string;
    machine?: string;
    shape: JobShape;
    tier?: Tier;
    /** Deadline of a headless run, in minutes: unset is DEFAULT_JOB_MAX_MINUTES, null is none. */
    maxMinutes?: number | null;
    /** omp's thinking level for a headless run (`--thinking`); unset: omp picks it. */
    thinking?: ThinkingLevel;
    enabled: boolean;
    /** When `job pause` paused it; unset while it runs, and on a job paused before toli recorded this. */
    pausedAt?: string;
    createdAt: string;
};

/**
 * `previousRun`: the job's lastRun before this claim, restored when the run is released (releaseJob). `retry`: this run
 * is the one retry of a timed-out run. `skippedThrough`: the newest slot recorded as skipped while this run was in
 * flight (src/jobs/skipped.ts).
 */
export type RunningRun = {
    runId: string;
    via: Via;
    startedAt: string;
    previousRun?: string;
    retry?: boolean;
    skippedThrough?: string;
};

export type JobState = {
    lastRun?: string;
    running?: RunningRun;
    lastStatus?: RunStatus;
    lastFinished?: string;
    lastResult?: string;
    /** The last run timed out and was no retry itself: due once more at once, then the schedule resumes. */
    retryDue?: boolean;
    /** The cron this state's schedule window belongs to; a config edit that changes it is noticed against this. */
    cron?: string;
    /** When `cron` was first seen changed (or first recorded on older state): no earlier slot of it counts as missed. */
    cronSeenAt?: string;
    /** When `job remove` removed the job: its state is kept as this record, so the health sweep can say why it went. */
    removedAt?: string;
    /** runIds of the ok headless runs whose omp session is kept (src/jobs/headless.ts), oldest first. */
    okSessions?: string[];
};

type JobsFile = { jobs: JobConfig[] };
type JobStateFile = { jobs: Record<string, JobState> };

export type BegunRun = { runId: string; prompt: string };

/** A run still marked running after this long is treated as dead and recorded as failed. */
export const STALE_RUN_MS = 3 * 60 * 60 * 1000;

export function loadJobs(): JobConfig[] {
    return readJson<JobsFile>(paths.jobsConfig(), { jobs: [] }).jobs;
}

function updateJobs<T>(fn: (jobs: JobConfig[]) => T): T {
    return withLock(paths.lock("jobs-config"), () => {
        const jobs = loadJobs();
        const result = fn(jobs);
        writeJsonAtomic(paths.jobsConfig(), { jobs });
        return result;
    });
}

export function loadJobState(): Record<string, JobState> {
    return readJson<JobStateFile>(paths.jobsState(), { jobs: {} }).jobs;
}

/** Read-modify-write of state/jobs.json under one lock, so concurrent ticks never double-claim a run. */
export function updateJobState<T>(fn: (state: Record<string, JobState>) => T): T {
    return withLock(paths.lock("jobs-state"), () => {
        const state = loadJobState();
        const result = fn(state);
        writeJsonAtomic(paths.jobsState(), { jobs: state });
        return result;
    });
}

export function findJob(name: string): JobConfig {
    const job = loadJobs().find((entry) => entry.name === name);
    if (!job) throw new ToliError(`unknown job "${name}" (see \`bin/toli job list\`)`);
    return job;
}

/**
 * Jobs whose schedule matched a minute since their last run (or creation, or their cron's last change): enabled,
 * meant for this machine, and not already running. A window missed while asleep yields a single catch-up run.
 * Records each such job's current cron, so an edited cron's earlier slots never fire as a catch-up, and the slots due
 * while its run is still in flight (recordSkippedSlots).
 */
export function dueJobs(at: Date, machine: Machine): JobConfig[] {
    const jobs = loadJobs();
    return updateJobState((state) =>
        jobs.filter((job) => {
            if (!job.enabled) return false;
            if (job.machine && job.machine !== machine.name) return false;
            const jobState = state[job.name] ?? {};
            state[job.name] = jobState;
            const since = windowStart(job, jobState, at);
            noteCron(job, jobState, at);
            if (jobState.running) {
                recordSkippedSlots(job, jobState.running, since, at, machine);
                return false;
            }
            if (jobState.retryDue) return true;
            return cronFiredBetween(parseCron(job.cron), since, at);
        }),
    );
}

function newRunId(at: Date): string {
    const compact = at
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d+Z$/, "Z");
    return `${compact}-${crypto.randomUUID().slice(0, 6)}`;
}

/** Claim a run: marks it running with a fresh runId and consumes the current schedule window. */
export function beginJob(name: string, via: Via): BegunRun {
    const job = findJob(name);
    const machine = loadMachine();
    const at = now();
    const runId = updateJobState((state) => {
        const jobState = state[name] ?? {};
        state[name] = jobState;
        if (jobState.running) {
            throw new ToliError(
                `job ${name} is already running (run ${jobState.running.runId} since ${jobState.running.startedAt})`,
            );
        }
        const id = newRunId(at);
        jobState.running = {
            runId: id,
            via,
            startedAt: at.toISOString(),
            ...(jobState.lastRun === undefined ? {} : { previousRun: jobState.lastRun }),
            ...(jobState.retryDue ? { retry: true } : {}),
        };
        delete jobState.retryDue;
        jobState.lastRun = at.toISOString();
        noteCron(job, jobState, at);
        return id;
    });
    return { runId, prompt: buildPrompt(job, runId, via, machine) };
}

/**
 * Record a run's result, clear running, and forward it to the coordinator on a worker unless it is a quiet ok run.
 * A run whose result (or, from runHeadless, whose output) shows a broken login is recorded as `failed: auth` with its
 * fix. One auth outage raises one result: while the job's previous run failed on auth too, the next is recorded quiet
 * (never a wake, never forwarded) until a run gets past it.
 */
export function finishJob(
    name: string,
    runId: string,
    body: string,
    reported: RunStatus,
    quiet = false,
    auth: AuthFailure | null = reported === "timed-out" ? null : authFailure(body, 0),
): string {
    const status: RunStatus = auth === null ? reported : "failed: auth";
    let silent = quiet && status === "ok";
    const machine = loadMachine();
    const at = now();
    const { path, run: finished } = updateJobState((state) => {
        const jobState = state[name];
        const running = jobState?.running;
        if (!jobState || !running || running.runId !== runId) {
            throw new ToliError(
                `job ${name} has no running run ${runId}${running ? ` (running: ${running.runId})` : ""}`,
            );
        }
        const resultPath = newResultPath(name, running.startedAt);
        // The same outage as the last run's: kept in the history, not raised again.
        const repeated = auth !== null && jobState.lastStatus === "failed: auth";
        if (repeated) silent = true;
        const authLines =
            auth === null
                ? []
                : [
                      `Sign-in failed: ${auth.line}`,
                      `Fix: ${auth.fix}; the next run that gets past it clears this.`,
                      ...(repeated ? ["The job's previous run failed on this sign-in too: not raised again."] : []),
                      "",
                  ];
        const header = [
            `# job ${name}`,
            "",
            `- job: ${name}`,
            `- runId: ${runId}`,
            `- machine: ${machine.name}`,
            `- via: ${running.via}`,
            `- started: ${running.startedAt}`,
            `- finished: ${at.toISOString()}`,
            `- status: ${status}`,
            ...(auth === null ? [] : [`- fix: ${auth.fix}`]),
            ...(running.retry ? ["- retry: yes"] : []),
            ...(silent ? ["- quiet: yes"] : []),
        ].join("\n");
        writeTextAtomic(resultPath, `${header}\n\n${[...authLines, body.trimEnd()].join("\n")}\n`);
        // Written when it arrived by toli's clock (now()), the one `after` stamps are on: listResults skips by it.
        utimesSync(resultPath, at, at);
        delete jobState.running;
        jobState.lastStatus = status;
        jobState.lastFinished = at.toISOString();
        jobState.lastResult = resultPath;
        // A run cut off at its deadline (often by a sleeping machine) runs once more at once; a retry never retries.
        if (status === "timed-out" && !running.retry) jobState.retryDue = true;
        return { path: resultPath, run: running };
    });
    if (!silent && machine.role === "worker" && machine.coordinator) {
        const result = forwardedResult(readFileSync(path, "utf8"), path, machine);
        queueOutbox(machine, `job ${name}`, result, `${stamp(at)}-${name}-${finished.runId}`);
        deliverOutbox(machine);
    }
    return path;
}

/**
 * Give back a claimed run that never started (omp's auth broker was down: src/harness/broker.ts): no result, nothing
 * recorded as run, and the schedule window it consumed is due again.
 */
export function releaseJob(name: string, runId: string): void {
    updateJobState((state) => {
        const jobState = state[name];
        const running = jobState?.running;
        if (!jobState || running?.runId !== runId) return;
        delete jobState.running;
        if (running.previousRun === undefined) delete jobState.lastRun;
        else jobState.lastRun = running.previousRun;
        if (running.retry) jobState.retryDue = true;
    });
}

function add(argv: string[]): void {
    const args = new Args(argv, {
        values: ["cron", "prompt", "project", "machine", "shape", "tier", "max-minutes", "thinking"],
    });
    args.maxPositional(1);
    const name = requireName("job", args.positional[0]);
    const cron = args.str("cron");
    const prompt = args.str("prompt");
    if (!cron) throw new ToliError('job add needs --cron "<m h dom mon dow>"');
    if (!prompt) throw new ToliError('job add needs --prompt "<text>"');
    parseCron(cron);
    const shape = args.str("shape") ?? "scout";
    if (shape !== "scout" && shape !== "ship") throw new ToliError("--shape must be scout or ship");
    const tier = parseOptionalTier(args.str("tier"));
    const project = args.str("project");
    if (project !== undefined) requireKnownProject(project);
    const machineName = args.str("machine");
    if (machineName !== undefined) requireName("machine", machineName);
    const maxValue = args.str("max-minutes");
    const maxMinutes = maxValue === "none" ? null : maxValue === undefined ? undefined : Number(maxValue);
    if (typeof maxMinutes === "number" && !(Number.isInteger(maxMinutes) && maxMinutes >= 1))
        throw new ToliError("--max-minutes must be a whole number of minutes (at least 1) or none");
    const thinking = parseOptionalThinking(args.str("thinking"));
    updateJobs((jobs) => {
        if (jobs.some((entry) => entry.name === name)) throw new ToliError(`job "${name}" already exists`);
        jobs.push({
            name,
            cron,
            prompt,
            ...(project === undefined ? {} : { project }),
            ...(machineName === undefined ? {} : { machine: machineName }),
            shape,
            ...(tier === undefined ? {} : { tier }),
            ...(maxMinutes === undefined ? {} : { maxMinutes }),
            ...(thinking === undefined ? {} : { thinking }),
            enabled: true,
            createdAt: now().toISOString(),
        });
    });
    // A job added again under a removed one's name starts afresh: its removal record goes. Its cron is recorded
    // as of creation, so the window runs from `createdAt`.
    updateJobState((state) => {
        state[name] = { cron };
    });
    out(`added job ${name} (${cron})`);
}

function setEnabled(argv: string[], enabled: boolean): void {
    const args = new Args(argv);
    args.maxPositional(1);
    const name = args.pos(0, "name");
    updateJobs((jobs) => {
        const job = jobs.find((entry) => entry.name === name);
        if (!job) throw new ToliError(`unknown job "${name}"`);
        job.enabled = enabled;
        if (enabled) delete job.pausedAt;
        else job.pausedAt ??= now().toISOString();
    });
    out(`${enabled ? "resumed" : "paused"} job ${name}`);
}

function remove(argv: string[]): void {
    const args = new Args(argv);
    args.maxPositional(1);
    const name = args.pos(0, "name");
    updateJobs((jobs) => {
        const index = jobs.findIndex((entry) => entry.name === name);
        if (index === -1) throw new ToliError(`unknown job "${name}"`);
        jobs.splice(index, 1);
    });
    // Kept as a removal record, so the health sweep can say why the job went.
    updateJobState((state) => {
        state[name] = { removedAt: now().toISOString() };
    });
    out(`removed job ${name} (past results kept in data/jobs/${name}/)`);
}

/** `job due`: what the lead session's extension starts in-session; nothing while a maintenance STOP holds. */
function due(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(0);
    const jobs = currentStop() === null ? dueJobs(now(), loadMachine()) : [];
    if (args.bool("json")) {
        printJson(jobs);
        return;
    }
    if (jobs.length === 0) {
        out("nothing due");
        return;
    }
    for (const job of jobs) out(`${job.name}\t${job.cron}`);
}

function parseVia(value: string | undefined): Via {
    if (value !== "session" && value !== "headless") throw new ToliError("--via must be session or headless");
    return value;
}

function begin(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"], values: ["via"] });
    args.maxPositional(1);
    const begun = beginJob(args.pos(0, "name"), parseVia(args.str("via")));
    if (args.bool("json")) printJson(begun);
    else out(begun.prompt);
}

function finish(argv: string[]): void {
    const args = new Args(argv, { booleans: ["quiet"], values: ["status"] });
    args.maxPositional(2);
    const status = args.str("status") ?? "ok";
    if (status !== "ok" && status !== "failed") throw new ToliError("--status must be ok or failed");
    const body = readStdin();
    if (body.trim() === "") throw new ToliError("job finish needs the result on stdin");
    out(finishJob(args.pos(0, "name"), args.pos(1, "runId"), body, status, args.bool("quiet")));
}

export const jobSubcommands = { add, list, setEnabled, remove, due, begin, finish, ...resultSubcommands };
