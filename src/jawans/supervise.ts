// `bin/toli run supervise <runId>`: the detached process that starts each jawan run (src/jawans/launch.ts). It counts
// the run as load (state/runs/<runId>.json), runs the harness's headless command in the jawan's cwd with
// TOLI_ROLE=jawan (its own process group, output streamed to output.log), records the outcome, and posts it to the
// inbox, from where `bin/toli wake` (omp extension tick, Claude Code UserPromptSubmit hook) brings it into the lead's
// chat. A run has no wall-clock limit unless given `--max-time`; one that stalls (no progress for
// capacity.stallMinutes, src/jawans/progress.ts), hits its explicit limit without a report, or stops on a rate/usage
// limit is resumed: the same omp session continues (`omp --resume`), up to capacity.autoResume times per chain. One
// that ends on a network fault is requeued the same way, to start once the network is back (src/jawans/network.ts).
// A harness that stops at startup because omp's auth broker is unreachable is started again in the same run after the
// shared broker backoff, never counted as a run (src/harness/broker.ts).
// When a harness exits, the automation browsers its run left open are closed (src/jawans/browsers.ts); when the run
// ends without a continuation, the gates it started or joined that no live jawan waits on are stopped
// (src/forge/gate-owner.ts). The freed slot starts the oldest queued run.
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism, constants } from "node:os";
import { relative } from "node:path";
import { loadMachine, type Machine } from "../core/config.ts";
import { tailLines } from "../core/line-cut.ts";
import { adoptLoginEnv } from "../core/login-env.ts";
import { paths } from "../core/paths.ts";
import { now, warn } from "../core/util.ts";
import { capacityFor, DEFAULT_STALL_MINUTES, registerRun, removeRun } from "../fleet/resources.ts";
import { stopOrphanedGates } from "../forge/gate-owner.ts";
import { authFailure } from "../harness/auth-output.ts";
import { harnessConfig } from "../harness/harness.ts";
import { hitLimit, limitReset, parseUsage } from "../harness/limit-output.ts";
import { modelCatalog } from "../harness/model-catalog.ts";
import { limitPlan } from "../harness/models.ts";
import { isLiveStack } from "../projects/projects.ts";
import { loadBacklog } from "../records/backlog.ts";
import { addInboxItem } from "../records/inbox.ts";
import { runTaskEnd } from "../records/task-end.ts";
import { type Attempt, type ChildExit, KILL_GRACE_MINUTES, outliveSignals } from "./attempt.ts";
import { attemptPastBroker, waitUnlessKilled } from "./broker-retry.ts";
import { autoResume } from "./continue.ts";
import { LIMIT_STOP, signalDeathText } from "./death.ts";
import { ensureNodePreloadStub, jawanEnv, machineFakeVideoFile } from "./env.ts";
import { startQueued } from "./launch.ts";
import {
    answerLines,
    deadlineSection,
    hasReport,
    onlyHarnessErrors,
    usedTimeLimit,
    withoutMcpConnectWarnings,
} from "./limits.ts";
import {
    modelApiHost,
    NETWORK_REASON,
    networkFault,
    networkFaultError,
    networkRequeueAt,
    recordNetworkFault,
} from "./network.ts";
import { stallText } from "./progress.ts";
import { redactText } from "./redact-config.ts";
import { type JawanRun, loadRun, modelText, runMinuteMs, updateRun } from "./runs.ts";

const OUTPUT_TAIL = 4000;

/**
 * The end of the run's log within `limit` characters, in whole lines; when cut, it opens with a marker naming the full
 * log relative to toli's root, so the lead reads the rest there.
 */
function tail(path: string, limit: number): string {
    if (!existsSync(path)) return "";
    const text = readFileSync(path, "utf8").trimEnd();
    const kept = tailLines(text, limit);
    if (kept === null) return text;
    const marker = `[... earlier output cut; the full output is in ${relative(paths.root(), path)}]`;
    return kept === "" ? marker : `${marker}\n${kept}`;
}

function durationText(run: JawanRun): string {
    if (run.endedAt === null) return "";
    const seconds = Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000));
    return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

/**
 * How a killed run's harness ended, as the signal toli sent: a shell harness whose foreground command dies by signal n
 * exits 128 + n instead of dying by it, so `exit 143` from a killed run is SIGTERM.
 */
export function killedExit(exit: ChildExit): ChildExit {
    const code = exit.code;
    if (exit.signal !== null || code === null || code <= 128) return exit;
    const name = Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0];
    return name === undefined ? exit : { ...exit, code: null, signal: name };
}

/** The inbox title and body for a finished run; its output without omp's MCP connection warnings. */
export function outcomeMessage(run: JawanRun, output: string): { title: string; body: string } {
    const answer = redactText(withoutMcpConnectWarnings(output));
    const where = [run.task, run.project === null ? null : `(${run.project})`].filter(Boolean).join(" ");
    const title = `jawan ${run.id} ${run.status}: ${run.harness}${where === "" ? "" : ` ${where}`}`;
    const exit =
        run.exitCode === null ? (run.signal === null ? "" : ` (signal ${run.signal})`) : ` (exit ${run.exitCode})`;
    const lines = [
        `- run: ${run.id}`,
        `- harness: ${modelText(run)}${run.modelSource === undefined ? "" : ` (model from ${run.modelSource})`}`,
        ...(run.fallback === undefined
            ? []
            : [
                  `- limit fallback: ${run.fallback.from ?? "default"} -> ${run.fallback.to ?? "no retry"} (${run.fallback.reason})`,
              ]),
        ...(run.task === null ? [] : [`- task: ${run.task}`]),
        ...(run.project === null ? [] : [`- project: ${run.project}`]),
        `- status: ${run.status}${exit}${run.error === null ? "" : `: ${run.error}`}`,
        ...(run.resumeOf === undefined
            ? []
            : [
                  `- continues: ${run.resumeOf} (continuation ${run.resumeCount ?? 1}${run.resumeReason === undefined ? "" : `, ${run.resumeReason}`}${run.resumeSession === undefined ? ", fresh run" : ", same session resumed"})`,
              ]),
        ...(run.resumedBy === undefined
            ? []
            : [`- continued by: ${run.resumedBy} (started automatically, or queued for a free slot)`]),
        ...(run.replaces === undefined ? [] : [`- replaces: ${run.replaces.join(", ")} (spawn --replace)`]),
        ...(run.replacedBy === undefined ? [] : [`- replaced by: ${run.replacedBy} (spawn --replace)`]),
        `- started: ${run.startedAt}, took ${durationText(run)}`,
        `- log: ${relative(paths.root(), run.logPath)}`,
        `- brief: ${relative(paths.root(), run.briefPath)}`,
        "",
        "## Final output",
        "",
        "```text",
        answer === "" ? "(no output)" : answer,
        "```",
    ];
    return { title, body: lines.join("\n") };
}

/** Jawans report only to their own machine's lead (docs/sardars.md): the outcome goes to this machine's inbox. */
function postOutcome(machine: Machine, run: JawanRun): void {
    const { title, body } = outcomeMessage(run, tail(run.logPath, OUTPUT_TAIL));
    const inbox = addInboxItem(machine.name, title, body);
    updateRun(run.id, (record) => {
        record.inbox = inbox;
    });
}

/**
 * Start queued runs into free slots; one that cannot start has its failure posted. Returns one note per run, including
 * each queued run cancelled because its task was done or dropped meanwhile.
 * `diskKept`: the caller has seen to the disk already (the minute tick), so no inline keeper runs first.
 */
export function drainQueue(options: { diskKept?: boolean } = {}): string[] {
    const machine = loadMachine();
    const { started, failed, cancelled, held } = startQueued(options);
    for (const { run } of failed) postOutcome(machine, run);
    return [
        ...cancelled.map((run) => `jawan ${run.id}: not started from the queue, ${run.error}`),
        ...(held === null ? [] : [held]),
        ...started.map((run) => `jawan ${run.id}: started from the queue`),
        ...failed.map(({ run, error }) => `jawan ${run.id}: could not start from the queue: ${error}`),
    ];
}

/** The brief with its Deadline section replaced by one starting now, for the retry after a limit. */
function refreshDeadline(briefPath: string, maxMinutes: number | null, minuteMs: number): void {
    if (maxMinutes === null) return;
    const brief = readFileSync(briefPath, "utf8");
    const cut = brief.indexOf("\n## Deadline (auto)");
    const base = cut === -1 ? brief : brief.slice(0, cut);
    writeFileSync(briefPath, `${base.trimEnd()}\n${deadlineSection(now(), maxMinutes, minuteMs)}`);
}

/**
 * After an attempt that stopped on a rate or usage limit, retry once per limitPlan (src/harness/models.ts): on the
 * configured alternative or the next allowed lower tier, or on the same model after the reset, as attempt `attempt`.
 * The decision goes into the log and the run record. Returns the retry's attempt, or null when there is none.
 */
async function retryAfterLimit(
    id: string,
    first: Attempt,
    env: NodeJS.ProcessEnv,
    logFd: number,
    minuteMs: number,
    attempt: number,
): Promise<Attempt | null> {
    const run = loadRun(id);
    if (run.status === "killed" || first.timedOut || first.stalled || first.exit.error !== null) return null;
    if (!hitLimit(first.output, first.exit.code)) return null;
    const at = now();
    const plan = limitPlan(
        { harness: run.harness, model: run.model, tier: run.tier ?? null, work: run.work },
        limitReset(first.output, at),
        at,
        harnessConfig(),
        modelCatalog(run.harness),
    );
    const from = run.model ?? "the harness default";
    if (plan.kind === "none") {
        writeSync(logFd, `\n[toli] ${from} hit a rate/usage limit; no retry: ${plan.reason}\n`);
        updateRun(id, (record) => {
            record.fallback = {
                at: at.toISOString(),
                from: run.model,
                to: null,
                tier: null,
                waitedMinutes: 0,
                reason: plan.reason,
            };
        });
        return null;
    }
    const waitMinutes = plan.kind === "wait" ? plan.waitMinutes : 0;
    const to = plan.model ?? "the harness default";
    const note = `${from} hit a rate/usage limit; retrying once on ${to}${waitMinutes > 0 ? ` after ${waitMinutes} minutes` : ""} (${plan.reason})`;
    writeSync(logFd, `\n[toli] ${note}\n`);
    warn(`${id}: ${note}`);
    updateRun(id, (record) => {
        record.fallback = {
            at: at.toISOString(),
            from: run.model,
            to: plan.model,
            tier: plan.tier,
            waitedMinutes: waitMinutes,
            reason: plan.reason,
        };
        record.model = plan.model;
        record.tier = plan.tier;
    });
    if (waitMinutes > 0 && !(await waitUnlessKilled(id, waitMinutes, minuteMs))) return null;
    refreshDeadline(run.briefPath, run.maxMinutes, minuteMs);
    return (await attemptPastBroker(id, env, logFd, minuteMs, attempt)).last;
}

/** A run that ends on a task already done or dropped (the jawan closed it itself) runs the task-end hook once more. */
function endTaskOfRun(run: JawanRun): void {
    if (run.task === null) return;
    try {
        const task = loadBacklog().tasks.find((entry) => entry.id === run.task);
        if (task !== undefined) runTaskEnd(task);
    } catch (error) {
        warn(`task-end hook after ${run.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export async function superviseRun(id: string): Promise<void> {
    const machine = loadMachine();
    const initial = loadRun(id);
    // Killed between its launch and this start: record it and never run the harness.
    if (initial.status === "killed") {
        postOutcome(
            machine,
            updateRun(id, (run) => {
                run.endedAt = now().toISOString();
            }),
        );
        return;
    }
    registerRun({
        runId: id,
        pid: process.pid,
        from: machine.name,
        task: initial.task,
        startedAt: initial.startedAt,
        title: `jawan ${initial.harness}${initial.task === null ? "" : ` ${initial.task}`}`,
    });
    // Started by the lead service or the tick, the harness would lack the profile's provider keys.
    adoptLoginEnv();
    const env = jawanEnv(
        process.env,
        id,
        capacityFor(machine, availableParallelism()).cargoJobs,
        isLiveStack(initial.project),
        ensureNodePreloadStub(),
        machineFakeVideoFile(machine),
    );
    // The one task this jawan may close, hold or drop (src/records/backlog.ts ownTask).
    if (initial.task !== null) env.TOLI_TASK = initial.task;
    const logFd = openSync(initial.logPath, "a");
    const minuteMs = runMinuteMs();
    const outlive = outliveSignals(id);
    try {
        const first = await attemptPastBroker(id, env, logFd, minuteMs, 1);
        let last = first.last;
        try {
            last = (await retryAfterLimit(id, first.last, env, logFd, minuteMs, first.number + 1)) ?? first.last;
        } catch (error) {
            warn(`limit fallback of ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const result = last.exit;
        const timedOut = last.timedOut;
        // A harness killed by a signal toli did not send (systemd-oomd, the kernel OOM killer, someone's kill) names it.
        const signalled =
            result.signal !== null && !timedOut && !last.stalled && loadRun(id).status !== "killed"
                ? await signalDeathText(id, initial.startedAt, result.signal)
                : null;
        const output = existsSync(initial.logPath) ? readFileSync(initial.logPath, "utf8") : "";
        const reported = hasReport(output);
        const usage = parseUsage(last.output);
        // A harness that gave up on the model API with a network-class error (not one toli stopped or killed).
        const fault =
            result.error === null && !timedOut && !last.stalled && signalled === null
                ? networkFault(last.output, result.code)
                : null;
        // A harness or tool whose login is broken: its output tail says so, or a clean exit's answer opens with it.
        const auth =
            result.error === null && !timedOut && !last.stalled && signalled === null
                ? authFailure(result.code === 0 ? answerLines(output).join("\n") : last.output, result.code)
                : null;
        let finished = updateRun(id, (run) => {
            const exit = run.status === "killed" ? killedExit(result) : result;
            run.exitCode = exit.code;
            run.signal = exit.signal;
            run.endedAt = now().toISOString();
            if (usage !== null) run.usage = usage;
            if (run.status === "killed") return;
            if (result.error === null && last.stalled && !reported) {
                run.status = "stalled";
                run.error = `stopped: ${stallText(run.stallMinutes ?? DEFAULT_STALL_MINUTES)}, without a report`;
                return;
            }
            if (
                result.error === null &&
                run.maxMinutes !== null &&
                usedTimeLimit(last.elapsedMs, run.maxMinutes, minuteMs, timedOut) &&
                !reported
            ) {
                run.status = "time-limit";
                run.error = `stopped by its ${run.maxMinutes}-minute time limit without a report`;
                return;
            }
            // A run that reported and then stalled (waiting on nothing) delivered its work; one that printed only
            // harness errors (a 429, an API error) did not, whatever its exit code.
            const errorOnly = onlyHarnessErrors(output);
            run.status =
                ((result.code === 0 && !timedOut && !errorOnly) || (last.stalled && reported)) && auth === null
                    ? "done"
                    : "failed";
            if (result.error !== null) run.error = result.error;
            else if (timedOut) run.error = `timed out after ${(run.maxMinutes ?? 0) + KILL_GRACE_MINUTES} minutes`;
            else if (signalled !== null) run.error = signalled;
            else if (auth !== null) run.error = `auth: ${auth.line}; fix: ${auth.fix}`;
            else if (run.status === "failed" && hitLimit(last.output, result.code)) run.error = LIMIT_STOP;
            else if (run.status === "failed" && fault !== null) run.error = networkFaultError(fault);
            else if (errorOnly) run.error = "the harness printed only errors, no report";
        });
        const faulted = fault !== null && finished.status === "failed" && finished.error === networkFaultError(fault);
        if (faulted) recordNetworkFault(fault, fault.host ?? modelApiHost(finished.harness, finished.model));
        const stopped =
            finished.status === "stalled"
                ? { reason: "stalled", text: `stalled (${stallText(finished.stallMinutes ?? DEFAULT_STALL_MINUTES)})` }
                : finished.status === "time-limit"
                  ? { reason: "time-limit", text: `hit its ${finished.maxMinutes}-minute time limit` }
                  : faulted
                    ? { reason: NETWORK_REASON, text: `failed on a network fault (${fault.line})` }
                    : null;
        if (stopped !== null) {
            try {
                finished = autoResume(machine, finished, stopped.reason, stopped.text, {
                    notBefore: networkRequeueAt(finished, now()),
                });
            } catch (error) {
                warn(`auto-resume of ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        postOutcome(machine, finished);
        endTaskOfRun(finished);
    } finally {
        outlive();
        closeSync(logFd);
        removeRun(id);
    }
    // A gate this run started or joined has nobody waiting on it now, unless a continuation of the run does.
    try {
        for (const note of await stopOrphanedGates(id)) appendFileSync(initial.logPath, `\n[toli] ${note}\n`);
    } catch (error) {
        warn(`stopping the gates of ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The finished run freed a slot.
    try {
        for (const note of drainQueue()) warn(note);
    } catch (error) {
        warn(`starting queued runs failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}
