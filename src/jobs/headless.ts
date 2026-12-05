// A scheduled job's headless run (`job tick`, `job run`): one omp on the job's tier's model, registered as load while it
// runs, stopped at the job's deadline (`maxMinutes` in config/jobs.json) or when it stalls, and its result recorded
// when the agent never called `job finish`: from its final message when it exited 0 (src/jobs/verdict.ts), else its
// captured output. Details: docs/jobs.md.
import { rmSync } from "node:fs";
import { loadMachine } from "../core/config.ts";
import { adoptLoginEnv } from "../core/login-env.ts";
import { paths } from "../core/paths.ts";
import { runCombined } from "../core/run-combined.ts";
import { NO_USER_TMUX } from "../core/tmux-env.ts";
import { now, ToliError, warn } from "../core/util.ts";
import { registerRun, removeRun, stallMinutes } from "../fleet/resources.ts";
import { authFailure } from "../harness/auth-output.ts";
import { brokerText, noteOmpRun } from "../harness/broker.ts";
import { choiceText } from "../harness/models.ts";
import { headlessOmpArgs, isThinkingLevel, OMP_THINKING_LEVELS, type ThinkingLevel } from "../harness/omp-args.ts";
import { sessionFile } from "../jawans/launch.ts";
import { briefStallMinutes, stallText, watchStall } from "../jawans/progress.ts";
import { runMinuteMs } from "../jawans/runs.ts";
import { HARNESS_STOP_GRACE_MS, type StopRoot, stopTree } from "../jawans/stop.ts";
import { loadRetention } from "../records/prune.ts";
import { type BegunRun, finishJob, type JobConfig, loadJobState, releaseJob, updateJobState } from "./jobs.ts";
import { holdAwake } from "./keep-awake.ts";
import { attemptWithinLimits, jobModel, type Outcome } from "./limit-pause.ts";
import { JOB_RUN_ENV } from "./run-env.ts";
import { deriveResult } from "./verdict.ts";

/** A headless run's deadline when its job in config/jobs.json sets no `maxMinutes`. */
export const DEFAULT_JOB_MAX_MINUTES = 30;

/** The job's headless deadline in minutes (null: none); a hand-edited value that is no whole minute count is refused. */
export function jobMaxMinutes(job: JobConfig): number | null {
    const value = job.maxMinutes;
    if (value === undefined) return DEFAULT_JOB_MAX_MINUTES;
    if (value === null || (Number.isInteger(value) && value >= 1)) return value;
    throw new ToliError(
        `job ${job.name}: maxMinutes in config/jobs.json must be a whole number of minutes (at least 1) or null, got ${JSON.stringify(value)}`,
    );
}

/** The job's omp thinking level (null: omp picks it); a hand-edited level omp does not take is refused. */
export function jobThinking(job: JobConfig): ThinkingLevel | null {
    const value: unknown = job.thinking;
    if (value === undefined) return null;
    if (isThinkingLevel(value)) return value;
    throw new ToliError(
        `job ${job.name}: thinking in config/jobs.json must be one of ${OMP_THINKING_LEVELS.join(", ")}, got ${JSON.stringify(value)}`,
    );
}

/** How many ok runs of a job keep their omp session, so a run that ended ok but short can still be examined. */
const KEPT_OK_SESSIONS = 3;

/** Keep the ok run `runId`'s session as the job's newest, deleting the session of the ok run that falls out. */
function keepOkSession(name: string, runId: string): void {
    const dropped = updateJobState((state) => {
        const jobState = state[name] ?? {};
        state[name] = jobState;
        const kept = [...(jobState.okSessions ?? []), runId];
        jobState.okSessions = kept.slice(-KEPT_OK_SESSIONS);
        return kept.slice(0, -KEPT_OK_SESSIONS);
    });
    for (const old of dropped) rmSync(paths.jobSessionDir(old), { recursive: true, force: true });
}

/** Each headless run in progress in this process: stopping its omp tree resolves to the pids that outlived SIGKILL. */
const liveRuns = new Set<() => Promise<number[]>>();

/** Stop every headless run in progress in this process (the tick past its deadline); the pids that outlived SIGKILL. */
export async function stopHeadlessRuns(): Promise<number[]> {
    return (await Promise.all([...liveRuns].map((stop) => stop()))).flat();
}

/**
 * Run a claimed job in headless omp on its tier's model, counted as load (a run record) while it runs. It is stopped
 * at its job's deadline (`maxMinutes` in config/jobs.json, DEFAULT_JOB_MAX_MINUTES when unset, none when null), its
 * result then `timed-out`, and sooner when it shows no progress for capacity.stallMinutes, or the minutes of its
 * prompt's `Stall:` header line (src/jawans/progress.ts).
 * A run stopped by a rate or usage limit retries once on a lower allowed tier (never waiting: the tick runs every
 * minute) within the same deadline; a limit that names a later reset also pauses the model's due jobs until then
 * (limitPauseFor). One omp could not start because its auth broker is down is no run: it is released (releaseJob),
 * the job stays due, and the tick starts it once the broker backoff ends (src/harness/broker.ts). If the agent never
 * called `job finish`, record its captured output: after its final message as the result when omp exited 0, `ok` when
 * that states the job's verdict line and `unfinished` when not (deriveResult), else as a `failed` or `timed-out` run.
 */
export async function runHeadless(job: JobConfig, begun: BegunRun): Promise<string> {
    const name = job.name;
    // The prompt's Stall: line replaces capacity.stallMinutes; a malformed one fails before the run is registered,
    // as does a malformed maxMinutes.
    const stall = briefStallMinutes(begun.prompt) ?? stallMinutes(loadMachine());
    const maxMinutes = jobMaxMinutes(job);
    const thinking = jobThinking(job);
    const deadlineAt = maxMinutes === null ? null : Date.now() + maxMinutes * runMinuteMs();
    registerRun({
        runId: begun.runId,
        pid: process.pid,
        from: loadMachine().name,
        task: null,
        startedAt: now().toISOString(),
        title: `job ${name}`,
        job: name,
    });
    // The tick starts toli with PATH alone; omp needs the login profile's provider keys.
    adoptLoginEnv();
    // A Mac stays awake for the run, so sleep never cuts it off mid-way (src/jobs/keep-awake.ts).
    const releaseAwake = holdAwake();
    const choice = jobModel(job);
    let model: string | null;
    let fallback: string;
    let result: Outcome;
    const sessionDir = paths.jobSessionDir(begun.runId);
    let stalled = false;
    let timedOut = false;
    try {
        const attempt = async (chosen: string | null): Promise<Outcome> => {
            let root: StopRoot | null = null;
            const stopping: Promise<number[]>[] = [];
            const stopNow = (): Promise<number[]> =>
                root === null ? Promise.resolve([]) : stopTree(root, HARNESS_STOP_GRACE_MS);
            const stop = (): void => {
                stopping.push(stopNow());
            };
            const left = deadlineAt === null ? null : deadlineAt - Date.now();
            if (left !== null && left <= 0) {
                timedOut = true;
                return { code: 124, output: "", stdout: "" };
            }
            const deadline =
                left === null
                    ? null
                    : setTimeout(() => {
                          timedOut = true;
                          stop();
                      }, left);
            const stopWatch = watchStall(
                () => ({ pid: root?.pid ?? null, logPath: null, sessionDir, cwd: paths.root() }),
                stall,
                runMinuteMs(),
                () => {
                    stalled = true;
                    stop();
                },
            );
            liveRuns.add(stopNow);
            try {
                return await runCombined(
                    headlessOmpArgs(begun.prompt, paths.root(), null, chosen, { dir: sessionDir }, thinking),
                    {
                        cwd: paths.root(),
                        // toli refuses this unwatched run what its prompt forbids (src/jobs/run-guard.ts), and its
                        // tmux never reaches the user's server (src/core/tmux-env.ts).
                        env: { ...NO_USER_TMUX, [JOB_RUN_ENV]: `${name} ${begun.runId}` },
                        onStart: (started) => {
                            root = { pid: started, spawnedAtMs: Date.now() };
                            if (timedOut) stop();
                        },
                    },
                );
            } finally {
                liveRuns.delete(stopNow);
                if (deadline !== null) clearTimeout(deadline);
                stopWatch();
                // omp's children that ignore SIGTERM end with it: the attempt is over once none is left.
                const survivors = (await Promise.all(stopping)).flat();
                if (survivors.length > 0) warn(`job ${name}: pid ${survivors.join(", ")} outlived SIGKILL`);
            }
        };
        ({ result, model, fallback } = await attemptWithinLimits(job, choice, attempt));
    } finally {
        releaseAwake();
        removeRun(begun.runId);
    }
    // omp stopped at startup because its auth broker is down: no run, the window stays due for the broker's return.
    const broker = timedOut || stalled ? null : noteOmpRun(result.output, result.code);
    if (broker !== null && loadJobState()[name]?.running?.runId === begun.runId) {
        rmSync(sessionDir, { recursive: true, force: true });
        releaseJob(name, begun.runId);
        return `job ${name} ${begun.runId}: not run: ${brokerText(broker)}; the job stays due`;
    }
    if (timedOut) fallback += `; stopped: timed out after ${maxMinutes} min (maxMinutes in config/jobs.json)`;
    else if (stalled) fallback += `; stopped: ${stallText(stall)}`;
    const ran = `omp ${choiceText({ ...choice, model })}${thinking === null ? "" : `, thinking ${thinking}`}${fallback}`;
    const stillRunning = loadJobState()[name]?.running?.runId === begun.runId;
    // An agent that exited 0 without `job finish` still printed its final message: that is the result (T4714).
    const derived =
        stillRunning && !timedOut && !stalled && result.code === 0 ? deriveResult(job.prompt, result.stdout) : null;
    // A run that stopped on a broken login says so in its output's tail, or its final message opens with it.
    const auth =
        stillRunning && !timedOut && !stalled
            ? authFailure(result.code === 0 ? result.stdout : result.output, result.code)
            : null;
    const failed =
        timedOut ||
        stalled ||
        result.code !== 0 ||
        auth !== null ||
        derived?.status === "unfinished" ||
        (!stillRunning && loadJobState()[name]?.lastStatus?.startsWith("failed") === true);
    // A failed or unfinished run's session stays for the resume command omp printed, and an ok run's among the job's
    // last KEPT_OK_SESSIONS ok runs; `bin/toli prune` removes them later.
    const session = sessionFile(sessionDir);
    if (session === null) rmSync(sessionDir, { recursive: true, force: true });
    else if (!failed) keepOkSession(name, begun.runId);
    const resume =
        session === null
            ? []
            : [
                  "",
                  `Session kept: resume it with \`omp --cwd ${paths.root()} --session-dir ${sessionDir} --resume ${session}\` (\`bin/toli prune\` removes it after ${loadRetention().jobResultsDays} days${failed ? "" : `, or sooner once it is no longer among this job's last ${KEPT_OK_SESSIONS} ok runs`}).`,
              ];
    if (!stillRunning)
        return `job ${name} ${begun.runId}: finished by the agent (${ran}, exit ${result.code})${session === null ? "" : `; session kept in ${sessionDir}`}`;
    const capture = ["```text", result.output.trimEnd(), "```"];
    if (derived !== null) {
        const message = result.stdout.trim();
        const status = auth === null ? derived.status : "failed: auth";
        const why = auth === null ? derived.why : "it opens with a sign-in failure";
        const note =
            message === ""
                ? "omp exited 0 without calling `bin/toli job finish` and printed no final message: result unfinished."
                : `omp exited 0 without calling \`bin/toli job finish\`; toli recorded its final message above as the result, ${status}: ${why}.`;
        const body = [
            ...(message === "" ? [] : [message, ""]),
            note,
            `Model: ${ran}.`,
            "",
            "Captured output (stdout and stderr):",
            ...capture,
            ...resume,
        ].join("\n");
        const path = finishJob(name, begun.runId, body, derived.status, false, auth);
        return `job ${name} ${begun.runId}: ${ran}, exit 0 without job finish, result ${status} from its final message, ${path}`;
    }
    const lead = timedOut
        ? `Timed out: omp was still running at this job's deadline of ${maxMinutes} min (maxMinutes in config/jobs.json) and was stopped without calling \`bin/toli job finish\`; captured output follows.`
        : `omp exited ${result.code} without calling \`bin/toli job finish\`; captured output follows.`;
    const body = [lead, `Model: ${ran}.`, "", ...capture, ...resume].join("\n");
    const path = finishJob(name, begun.runId, body, timedOut ? "timed-out" : "failed", false, auth);
    return `job ${name} ${begun.runId}: ${ran}, ${timedOut ? "timed out" : `exit ${result.code}`}${auth === null ? "" : " on a broken login"}, result ${path}`;
}
