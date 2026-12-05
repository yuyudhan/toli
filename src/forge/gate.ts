// Gates: a project's long verification command (e.g. `just verify all`) run at most once per tree. A record per
// tree (the git tree of HEAD, so a commit with the same files shares the result) and recipe lives in
// state/gates/<project>/; a passed one is never run again, a running one is attached to, never started twice. A pass
// carries a proof only this installation's runner can write (src/forge/gate-record.ts): a pre-push hook asks
// `bin/toli gate check` for it, so an environment variable set by hand never skips anything. The gate itself runs
// under a detached runner (`bin/toli gate runner <record>`, src/forge/gate-runner.ts) that outlives its callers (a
// hook timing out, ssh dropping, the starting process exiting: a recipe already running runs on to its end, T4418; one
// still waiting in line for a slot leaves it once every caller has been gone for a minute, src/forge/gate-caller.ts),
// and has no fixed time limit: it stops a gate that made no progress for the stall minutes
// (config/machine.json capacity.gateStallMinutes): its log did not grow, its checkout did not change and its process
// tree burned almost no CPU (the jawan stall check, src/jawans/progress.ts), and one that runs away (over 3 times the
// longest of its recent passes, or printing failures for 30 minutes, src/forge/gate-supervise.ts). A build that links
// silently for a long time keeps its gate alive through its CPU use. A gate only `bin/toli spawn` jawans started or
// joined is stopped by toli once all of them ended (src/forge/gate-owner.ts). A gate is never started in a checkout
// its project's release train works in (releaseTrainIn, T4662).
import { spawn as spawnChild } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { bunCommand } from "../core/bun-argv.ts";
import { type Machine, machineSettings } from "../core/config.ts";
import { checkoutDirty, filesTree, git, headSha, mergeHeads, treeSha } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { now, out, pidAlive, ToliError, warn, withLock, writeJsonAtomic } from "../core/util.ts";
import { diskBeforeGate } from "../fleet/disk-before-work.ts";
import { releaseTrainIn } from "../fleet/release-priority.ts";
import { runMinuteMs } from "../jawans/runs.ts";
import { checkBase } from "./check-base.ts";
import { addCaller, thisCaller } from "./gate-caller.ts";
import { currentRun, joinGate } from "./gate-owner.ts";
import {
    baseText,
    checkedMerge,
    type GateRecord,
    inProgress,
    logDecision,
    outcomeText,
    readRecord,
    reconcile,
    recordFile,
    sealedPass,
    short,
} from "./gate-record.ts";

const DEFAULT_STALL_MINUTES = 30;
/** How often an attached caller re-reads the record and the log. */
const FOLLOW_POLL_MS = 250;

/** `capacity.gateStallMinutes`: minutes without gate progress (output, file change or CPU use) before it is stopped. */
function gateStallMinutes(machine: Partial<Machine>): number {
    const raw = machine.capacity?.gateStallMinutes;
    if (raw === undefined) return DEFAULT_STALL_MINUTES;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError("config/machine.json capacity.gateStallMinutes must be a positive number");
    return raw;
}

/** Copy the log's complete new lines (all of it once the gate ended) to stdout; returns the new offset. */
function printLog(log: string, offset: number, final: boolean): number {
    if (!existsSync(log)) return offset;
    const size = statSync(log).size;
    if (size <= offset) return offset;
    const buffer = Buffer.alloc(size - offset);
    const fd = openSync(log, "r");
    try {
        readSync(fd, buffer, 0, buffer.length, offset);
    } finally {
        closeSync(fd);
    }
    const end = final ? buffer.length : buffer.lastIndexOf(0x0a) + 1;
    if (end > 0) out(buffer.subarray(0, end).toString("utf8"));
    return offset + end;
}

/** Wait for a running gate to end, following its log (`stream`), and return its final record. */
async function follow(file: string, stream: boolean): Promise<GateRecord> {
    let offset = 0;
    for (;;) {
        const record = reconcile(file);
        if (record === null) throw new ToliError(`gate record ${file} is gone`);
        const ended = !inProgress(record.status);
        if (stream) offset = printLog(record.log, offset, ended);
        if (ended) return record;
        await Bun.sleep(FOLLOW_POLL_MS);
    }
}

/** Start the detached runner of a fresh `running` record and record its pid. */
function startRunner(file: string, record: GateRecord): GateRecord {
    mkdirSync(paths.gatesDir(record.project), { recursive: true });
    writeJsonAtomic(file, record);
    const logFd = openSync(record.log, "w");
    let pid: number | undefined;
    try {
        const runner = spawnChild(...bunCommand([paths.codeBin(), "gate", "runner", file]), {
            cwd: paths.root(),
            detached: true,
            stdio: ["ignore", logFd, logFd],
            env: process.env,
        });
        runner.unref();
        pid = runner.pid;
    } finally {
        closeSync(logFd);
    }
    if (pid === undefined) {
        record.status = "failed";
        record.endedAt = now().toISOString();
        record.reason = "could not start its runner";
        writeJsonAtomic(file, record);
        return record;
    }
    record.pid = pid;
    // The real clock, not now() (which tests may fix): it is compared with the process table's start times.
    record.pidStartedAt = new Date().toISOString();
    writeJsonAtomic(file, record);
    return record;
}

/**
 * `stallMinutes` left out: config/machine.json capacity.gateStallMinutes (default 30). `waitUntil` (epoch ms): a
 * checkout that differs from HEAD is waited on until then (untilExactHead) instead of refused at once. `files`: run on
 * the checkout's files as they are, uncommitted changes included (`bin/toli check` before a commit), keyed on their
 * tree (filesTree), instead of refusing a checkout that is not exactly HEAD. `task`: the task the caller acts for
 * (`--task`), whose own release train may start gates in its clone (releaseTrainIn; else TOLI_TASK).
 */
export type GateRun = {
    project: string;
    dir: string;
    recipe: string;
    stallMinutes?: number | undefined;
    waitUntil?: number;
    files?: true;
    task?: string | undefined;
    json: boolean;
};

const DEFAULT_GATE_WAIT_MINUTES = 30;

/** `push --gate-wait <minutes>`: how long a push waits for a shared checkout to match HEAD (default 30; 0: not at all). */
export function parseGateWait(value: string | undefined): number {
    if (value === undefined) return DEFAULT_GATE_WAIT_MINUTES;
    const minutes = Number(value);
    if (!Number.isInteger(minutes) || minutes < 0) throw new ToliError("--gate-wait must be a whole number of minutes");
    return minutes;
}

/**
 * How the checkout differs from its HEAD commit, or null when it is exactly HEAD (changed tracked files and untracked,
 * not ignored ones: either can change what a gate sees). Whether it differs comes from git exit statuses
 * (checkoutDirty); the `git status --porcelain` lines only name the changes, and may be empty if git's output was lost.
 */
export function checkoutChanges(dir: string): string[] | null {
    if (!checkoutDirty(dir)) return null;
    const status = git(dir, ["status", "--porcelain"]);
    if (status.code !== 0) throw new ToliError(`git status failed in ${dir}: ${status.stderr.trim()}`);
    return status.stdout.split("\n").filter((line) => line.trim() !== "");
}

/**
 * Wait until the checkout is exactly HEAD or `deadline` (epoch ms) passes; returns null once it is, else its changes.
 * A shared same-branch clone (T1383) differs from HEAD whenever another jawan has an edit it has not committed yet,
 * and a gate run on such a tree proves nothing about the commit (a pushed file may need an edit that is not in it).
 * So the gate never runs on it: it waits for them to be committed (`bin/toli commit` moves HEAD, the checkout matches
 * it again), polling every twelfth of a run minute.
 */
async function untilExactHead(dir: string, deadline: number, say: (text: string) => void): Promise<string[] | null> {
    let waiting = false;
    for (;;) {
        const changes = checkoutChanges(dir);
        if (changes === null || Date.now() >= deadline) {
            if (waiting && changes === null) say(`gate: ${dir} matches its HEAD commit again; running the gate`);
            return changes;
        }
        if (!waiting) {
            const minutes = Math.max(1, Math.ceil((deadline - Date.now()) / runMinuteMs()));
            say(
                `gate: ${dir} differs from its HEAD commit (${changesText(changes)}), uncommitted edits such as other ` +
                    `jawans' in a shared clone; the gate runs only on exactly HEAD, so waiting up to ${minutes} ` +
                    `minute${minutes === 1 ? "" : "s"} for them to be committed (commit your own first)`,
            );
            waiting = true;
        }
        await Bun.sleep(Math.max(50, Math.round(runMinuteMs() / 12)));
    }
}

/**
 * Whether a gate's recipe passed but its pass was voided because HEAD or the checkout changed while it ran (the
 * runner's two reasons below): a waiting push runs it again on the new tree.
 */
export function changedWhileRunning(record: GateRecord): boolean {
    return record.status === "failed" && record.exitCode === 0 && (record.reason ?? "").includes(" while it ran");
}

/** At most five changed paths, then how many more. */
export function changesText(changes: string[]): string {
    if (changes.length === 0) return "changes git status did not list";
    const shown = changes.slice(0, 5).map((line) => line.slice(3));
    return changes.length > shown.length
        ? `${shown.join(", ")} and ${changes.length - shown.length} more`
        : shown.join(", ");
}

/**
 * Run a gate at the checkout's HEAD (or on its files, `files`), cached by tree and base (checkBase: what a changed-only
 * recipe checks against, handed to it as TOLI_CHECK_BASE): skip it when it already passed on this tree against this
 * base (at any commit), attach when it is running against it, wait while toli is stopping it (src/forge/gate-owner.ts:
 * a stopped gate is never joined), else start it under a detached runner and attach. Resolves to the gate's final
 * record. A pass or run on the same tree against another base (or from before toli recorded the base) is run again,
 * once it ended, against this one; so is one on the files of a `git merge` in progress that was not told that merge's
 * scope (checkedMerge).
 */
export async function runGate(input: GateRun): Promise<GateRecord> {
    const say = input.json ? warn : out;
    const changes =
        input.files === true
            ? null
            : input.waitUntil === undefined
              ? checkoutChanges(input.dir)
              : await untilExactHead(input.dir, input.waitUntil, say);
    if (changes !== null)
        throw new ToliError(
            `refusing to run the gate: ${input.dir} differs from its HEAD commit (${changesText(changes)})` +
                `${input.waitUntil === undefined ? "" : " still, at the end of the wait"}, so the result would not ` +
                "belong to any commit and could not be reused; commit them (or set them aside) first",
        );
    const sha = headSha(input.dir);
    const tree = input.files === true ? filesTree(input.dir) : treeSha(input.dir);
    const merging = input.files === true ? mergeHeads(input.dir) : [];
    const base = checkBase(input.project, input.dir);
    // Why `record` does not count for this run's scope, or null when it does.
    const outOfScope = (record: GateRecord): string | null => {
        if (record.base !== base) return `against ${baseText(record.base)}, not ${baseText(base)}`;
        if (merging.length > 0 && !checkedMerge(record, sha, merging))
            return `without the scope of the merge of ${merging.map(short).join(" ")} in progress`;
        return null;
    };
    const file = recordFile(input.project, tree, input.recipe);
    const run = currentRun();
    // A gate this run would start, not one that passed or runs already, needs free disk first (T3133): its build
    // fills a target the keeper must leave whole while it runs. Checked outside the record lock: the keeper can take
    // minutes, and a gate another caller starts meanwhile is joined below like any other.
    const existing = readRecord(file);
    const joinable =
        existing !== null &&
        outOfScope(existing) === null &&
        (sealedPass(existing, input.project, tree, input.recipe) ||
            (existing.pid !== null && inProgress(existing.status) && pidAlive(existing.pid)));
    if (!joinable) {
        const train = releaseTrainIn(input.project, input.dir, input.task ?? null);
        if (train !== null)
            throw new ToliError(
                `refusing to run the gate ${input.recipe} in ${input.dir}: ${input.project}'s release train ${train.id}` +
                    `${train.task === null ? "" : ` (${train.task})`} works in this checkout, and a gate here would ` +
                    "hold the train out of its own clone for hours; run it in the task's own worktree " +
                    "(`--task <T-id>`), on another machine (`bin/toli delegate`), or once the train's run ended",
            );
        const refusal = diskBeforeGate(say);
        if (refusal !== null)
            throw new ToliError(`refusing to run the gate ${input.recipe} in ${input.dir}: ${refusal}`);
    }
    type Decision = { record: GateRecord; action: "skip" | "attach" | "start" | "wait"; why?: string };
    const decide = (): Decision =>
        withLock(`${file}.lock`, (): Decision => {
            const existing = readRecord(file);
            const sealed = existing !== null && sealedPass(existing, input.project, tree, input.recipe);
            const scope = existing === null ? null : outOfScope(existing);
            if (existing !== null && sealed && scope === null) return { record: existing, action: "skip" };
            if (existing !== null && sealed) {
                const message =
                    `${existing.recipe} passed on tree ${short(tree)} at ${short(existing.sha)} ${scope}; running it ` +
                    "again, told this scope";
                logDecision(existing, "rescope", message);
                say(`gate: ${message}`);
            }
            if (existing?.status === "passed" && !sealed)
                logDecision(
                    existing,
                    "forged",
                    `${file} says passed but carries no valid proof; running the gate again`,
                );
            if (existing !== null && existing.pid !== null && pidAlive(existing.pid)) {
                if (existing.status === "stopping")
                    return { record: existing, action: "wait", why: "is being stopped (its jawans all ended)" };
                if (existing.status === "running" && scope !== null)
                    return { record: existing, action: "wait", why: `runs ${scope}` };
                if (existing.status === "running") {
                    joinGate(existing, run);
                    addCaller(existing);
                    writeJsonAtomic(file, existing);
                    return { record: existing, action: "attach" };
                }
            }
            const record = startRunner(file, {
                project: input.project,
                sha,
                tree,
                ...(input.files === true ? { files: true as const } : {}),
                ...(merging.length > 0 ? { merging } : {}),
                base,
                recipe: input.recipe,
                dir: input.dir,
                status: "running",
                pid: null,
                startedAt: now().toISOString(),
                ...(run === null ? {} : { owners: [run] }),
                callers: [thisCaller()],
                endedAt: null,
                lastOutputAt: null,
                exitCode: null,
                log: file.replace(/\.json$/, ".log"),
                stallMinutes: input.stallMinutes ?? gateStallMinutes(machineSettings()),
            });
            const gone =
                existing !== null && inProgress(existing.status)
                    ? `the last runner (pid ${existing.pid ?? "unknown"}) is gone; `
                    : "";
            if (record.status !== "running") return { record, action: "start" };
            const message =
                `${gone}starting ${input.recipe} at ${short(sha)} (${baseText(base)}) in ${input.dir} under runner pid ` +
                `${record.pid}, stopped only after ${record.stallMinutes} minutes without output, log ${record.log}`;
            logDecision(record, "start", message);
            say(`gate: ${message}`);
            return { record, action: "start" };
        });
    let decided = decide();
    while (decided.action === "wait") {
        const message =
            `${decided.record.recipe} at ${short(decided.record.sha)} (runner pid ${decided.record.pid}) ` +
            `${decided.why ?? "is running"}; waiting for it to end, then running the gate anew rather than joining it`;
        logDecision(decided.record, "wait", message);
        say(`gate: ${message}`);
        // reconcile: a run whose runner is gone is recorded killed, so the wait always ends.
        for (;;) {
            const status = reconcile(file)?.status;
            if (status === undefined || !inProgress(status)) break;
            await Bun.sleep(FOLLOW_POLL_MS);
        }
        decided = decide();
    }
    const { record, action } = decided;
    if (action === "skip") {
        const message =
            `${record.recipe} already passed at ${short(record.sha)} on tree ${short(tree)} against ${baseText(base)} ` +
            `(${record.endedAt}, proof ${short(record.proof ?? "")}), log ${record.log}; skipping the re-run`;
        logDecision(record, "skip", message);
        say(`gate: ${message}`);
        return record;
    }
    if (action === "attach") {
        const message =
            `attaching to ${record.recipe} at ${short(sha)}, running under runner pid ${record.pid} since ` +
            `${record.startedAt}; not starting a second copy, log ${record.log}`;
        logDecision(record, "attach", message);
        say(`gate: ${message}`);
    }
    if (record.status !== "running") return record;
    const final = await follow(file, !input.json);
    if (final.status === "passed") say(`gate: ${outcomeText(final)}`);
    return final;
}

/**
 * `push --gate`: a pass on the tree HEAD has now, waiting up to `waitMinutes` for the checkout to be exactly HEAD
 * (untilExactHead) and running the gate again when HEAD or the checkout changed under a run; refuses otherwise.
 */
export async function gateForPush(input: GateRun, waitMinutes: number): Promise<GateRecord> {
    const waitUntil = Date.now() + waitMinutes * runMinuteMs();
    for (;;) {
        const gate = await runGate({ ...input, waitUntil });
        const tree = treeSha(input.dir);
        if (gate.status === "passed" && tree === gate.tree) return gate;
        const moved = gate.status === "passed" || changedWhileRunning(gate);
        if (moved && Date.now() < waitUntil) {
            out(
                `gate: ${gate.reason ?? `HEAD moved to ${short(headSha(input.dir))}`}; running it again on the new tree`,
            );
            continue;
        }
        if (gate.status !== "passed")
            throw new ToliError(
                `refusing to push: gate ${input.recipe} ${gate.status} at ${short(gate.sha)}${gate.reason === undefined ? "" : ` (${gate.reason})`}, log ${gate.log}`,
            );
        throw new ToliError(
            `refusing to push: HEAD moved to ${short(headSha(input.dir))} (another tree) while the gate ran on ${short(gate.sha)}; run the push again`,
        );
    }
}
