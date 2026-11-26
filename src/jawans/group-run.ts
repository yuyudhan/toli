// A program run with a time limit as a process group of its own: a commit hook (src/projects/commit-hooks.ts) or a
// local hook (src/helpers/local.ts) that runs past its limit, or whose runner is stopped, is stopped together with
// everything it started (stopTree: SIGTERM to every member of its group and every descendant, SIGKILL to what is left
// after the grace), and the run ends only once none of them is left. Stopping the hook alone left what it started
// running on, orphaned: a `cargo test` under a timed-out hook kept its compilers busy, and the heavy-build slot its own
// `bin/toli build-slot` held stayed taken. Those callers are synchronous, so runGroupSync runs the group from a worker
// process (src/jawans/group-run-worker.ts) and waits for its result.
import { spawn as spawnChild } from "node:child_process";
import { constants } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { bunArgv } from "../core/bun-argv.ts";
import { run } from "../core/util.ts";
import { stopTree } from "./stop.ts";

/** After SIGTERM, how long a stopped group gets before SIGKILL. */
export const GROUP_STOP_GRACE_MS = 10_000;
/** After the program exits, how long output that a process it left in the background holds open may take to close. */
const OUTPUT_GRACE_MS = 2_000;
/** The signals that make the worker stop its group before it ends: Ctrl-C, a closed terminal, a supervisor's stop. */
export const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const WORKER = join(import.meta.dir, "group-run-worker.ts");

/** One program to run: its argv, cwd, whole environment, limit in ms (null: none) and the stop's grace in ms. */
export type GroupJob = {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number | null;
    graceMs: number;
};

/**
 * How a group run ended: the program's exit code (128 + the signal's number when a signal ended it, 127 when it could
 * not start), its output, `timedOut` (its group was stopped at the limit), `cancelled` (the signal that stopped the
 * runner, which then stopped the group; null: none) and `survivors`, the pids still alive after SIGKILL.
 */
export type GroupResult = {
    code: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: string | null;
    survivors: number[];
};

/** A child's exit as a shell reports it: its code, or 128 + the number of the signal that ended it. */
function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
    if (code !== null) return code;
    return signal === null ? 1 : 128 + constants.signals[signal];
}

/** Resolves once `stream` closed; listening from before it can close, so no close is missed. */
function closing(stream: Readable): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    stream.once("close", () => resolve());
    return promise;
}

/**
 * Run `job` in a process group of its own (spawned detached: its own session, so neither a terminal's signals nor its
 * runner's process group reach it by accident). At its limit, or once `cancel` aborts, the whole group and every
 * process it started are stopped, and this resolves only once none of them is left (or SIGKILL left survivors).
 */
export async function runGroup(job: GroupJob, cancel?: AbortSignal): Promise<GroupResult> {
    const [program, ...args] = job.argv;
    if (program === undefined) throw new Error("runGroup: empty command");
    const child = spawnChild(program, args, {
        cwd: job.cwd,
        env: job.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
    });
    const spawnedAtMs = Date.now();
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const closed = Promise.all([child.stdout, child.stderr].map(closing));
    const { promise: exited, resolve: ended } = Promise.withResolvers<number>();
    child.on("exit", (code, signal) => ended(exitCode(code, signal)));
    child.on("error", (error) => {
        stderr.push(Buffer.from(`${program}: ${error.message}\n`));
        ended(127);
    });
    let timedOut = false;
    let cancelled: string | null = null;
    const stopping: Promise<number[]>[] = [];
    const stop = (): void => {
        // A reaped root's pid may already be someone else's: only a live (or unreaped) group is stopped.
        if (stopping.length > 0 || child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
            return;
        stopping.push(stopTree({ pid: child.pid, spawnedAtMs }, job.graceMs, { unreaped: true }));
    };
    const limit =
        job.timeoutMs === null
            ? undefined
            : setTimeout(() => {
                  timedOut = true;
                  stop();
              }, job.timeoutMs);
    const onCancel = (): void => {
        cancelled = String(cancel?.reason);
        stop();
    };
    if (cancel?.aborted) onCancel();
    else cancel?.addEventListener("abort", onCancel, { once: true });
    let grace: Timer | undefined;
    try {
        const code = await exited;
        clearTimeout(limit);
        // The program may die on SIGTERM while a process it started ignores it: the run ends once all are gone.
        const survivors = (await Promise.all(stopping)).flat();
        const { promise: cutOff, resolve: cut } = Promise.withResolvers<void>();
        grace = setTimeout(cut, OUTPUT_GRACE_MS);
        await Promise.race([closed, cutOff]);
        child.stdout.destroy();
        child.stderr.destroy();
        return {
            code,
            stdout: Buffer.concat(stdout).toString(),
            stderr: Buffer.concat(stderr).toString(),
            timedOut,
            cancelled,
            survivors,
        };
    } finally {
        clearTimeout(limit);
        clearTimeout(grace);
        cancel?.removeEventListener("abort", onCancel);
    }
}

export type GroupRunOptions = {
    cwd: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    graceMs?: number;
};

/**
 * runGroup for a synchronous caller: `argv` with this process's environment plus `options.env`, run by a worker
 * process this waits for. A worker that fails reports as the program failing, its own error as the output.
 */
export function runGroupSync(argv: string[], options: GroupRunOptions): GroupResult {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...options.env }))
        if (value !== undefined) env[key] = value;
    const job: GroupJob = {
        argv,
        cwd: options.cwd,
        env,
        timeoutMs: options.timeoutMs ?? null,
        graceMs: options.graceMs ?? GROUP_STOP_GRACE_MS,
    };
    // From `/` and without `.env` files: Bun reads the bunfig.toml and `.env` files of the directory it starts in.
    const worker = run(bunArgv([WORKER]), { cwd: "/", stdin: JSON.stringify(job) });
    try {
        return JSON.parse(worker.stdout) as GroupResult;
    } catch {
        return {
            code: worker.code === 0 ? 1 : worker.code,
            stdout: "",
            stderr: `toli: the process-group runner for ${argv[0]} failed (exit ${worker.code}): ${worker.stderr}`,
            timedOut: false,
            cancelled: null,
            survivors: [],
        };
    }
}
