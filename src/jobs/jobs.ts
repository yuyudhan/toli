import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine, type Machine } from "../core/config.ts";
import { cronFiredBetween, localTime, localTimeZone, parseCron } from "../core/cron.ts";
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
import { parseOptionalTier, type Tier } from "../harness/models.ts";
import { projectCheckout, requireKnownProject } from "../projects/builtin.ts";
import { deliverOutbox, queueOutbox } from "./outbox.ts";
import { resultSubcommands } from "./results.ts";
import { nextRunAt, noteCron, OVERDUE_GRACE_MS, windowStart } from "./window.ts";

export type JobShape = "scout" | "ship";
export type Via = "session" | "headless";
/** A run's recorded status; `timed-out`: a headless run stopped at its job's deadline (`maxMinutes`). */
export type RunStatus = "ok" | "failed" | "timed-out";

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
    enabled: boolean;
    /** When `job pause` paused it; unset while it runs, and on a job paused before toli recorded this. */
    pausedAt?: string;
    createdAt: string;
};

export type RunningRun = { runId: string; via: Via; startedAt: string };

export type JobState = {
    lastRun?: string;
    running?: RunningRun;
    lastStatus?: RunStatus;
    lastFinished?: string;
    lastResult?: string;
    /** The cron this state's schedule window belongs to; a config edit that changes it is noticed against this. */
    cron?: string;
    /** When `cron` was first seen changed (or first recorded on older state): no earlier slot of it counts as missed. */
    cronSeenAt?: string;
    /** When `job remove` removed the job: its state is kept as this record, so the health sweep can say why it went. */
    removedAt?: string;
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
 * Records each such job's current cron, so an edited cron's earlier slots never fire as a catch-up.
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
            if (jobState.running) return false;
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

export function buildPrompt(job: JobConfig, runId: string, via: Via, machine: Machine): string {
    const lines = [
        `[toli job ${job.name} ${runId}]`,
        `Scheduled toli job "${job.name}" on machine ${machine.name} (run ${runId}, via ${via}).`,
        "",
        "Rules for scheduled runs:",
        "- Never push, merge, or open a PR. Never ask questions: nobody is watching this run.",
        "- Put anything that needs the user's decision into the result instead of asking.",
        job.shape === "scout"
            ? "- This is a scout job: read and report only; do not edit files."
            : '- If the work needs a commit, use `bin/toli commit <project> -m "..." -- <paths>` on the current branch only.',
    ];
    if (job.project) lines.push("", `Project: ${job.project} at ${projectCheckout(job.project)}`);
    lines.push(
        "",
        "Job:",
        job.prompt,
        "",
        `When done, pipe the final result (outcome, evidence, anything needing a decision) from ${paths.root()} into:`,
        `bin/toli job finish ${job.name} ${runId} <<'EOF'`,
        "<result>",
        "EOF",
        "If this run found nothing to do and changed nothing, add --quiet after the run id (never for a failure).",
    );
    return lines.join("\n");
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
        jobState.running = { runId: id, via, startedAt: at.toISOString() };
        jobState.lastRun = at.toISOString();
        noteCron(job, jobState, at);
        return id;
    });
    return { runId, prompt: buildPrompt(job, runId, via, machine) };
}

/** Record a run's result, clear running, and forward it to the coordinator on a worker unless it is a quiet ok run. */
export function finishJob(name: string, runId: string, body: string, status: RunStatus, quiet = false): string {
    const silent = quiet && status === "ok";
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
        let resultPath = join(paths.jobResultsDir(name), `${stamp(at)}.md`);
        for (let bump = 1; existsSync(resultPath); bump++) {
            resultPath = join(paths.jobResultsDir(name), `${stamp(new Date(at.getTime() + bump))}.md`);
        }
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
            ...(silent ? ["- quiet: yes"] : []),
        ].join("\n");
        writeTextAtomic(resultPath, `${header}\n\n${body.trimEnd()}\n`);
        delete jobState.running;
        jobState.lastStatus = status;
        jobState.lastFinished = at.toISOString();
        jobState.lastResult = resultPath;
        return { path: resultPath, run: running };
    });
    if (!silent && machine.role === "worker" && machine.coordinator) {
        queueOutbox(machine, `job ${name}`, readFileSync(path, "utf8"), `${stamp(at)}-${name}-${finished.runId}`);
        deliverOutbox(machine);
    }
    return path;
}

function add(argv: string[]): void {
    const args = new Args(argv, {
        values: ["cron", "prompt", "project", "machine", "shape", "tier", "max-minutes"],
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

/** A job's next run as `job list` shows it: local time and zone, `(overdue)` once past the grace, or why none. */
function nextRunText(job: JobConfig, jobState: JobState | undefined, here: string | null, at: Date): string {
    if (job.machine && here !== null && job.machine !== here) return `next=on ${job.machine}`;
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

function list(argv: string[]): void {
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
            jobState.running ? `running since ${jobState.running.startedAt}` : "",
            jobState.lastStatus ? `last=${jobState.lastStatus} ${jobState.lastFinished ?? ""}` : "",
        ];
        out(parts.filter((part) => part !== "").join("\t"));
    }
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

function due(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(0);
    const jobs = dueJobs(now(), loadMachine());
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
