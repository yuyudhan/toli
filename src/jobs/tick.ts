import { Args } from "../core/args.ts";
import { loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, pidAlive, readJson, ToliError, warn } from "../core/util.ts";
import { alertLowBattery } from "../fleet/battery.ts";
import { alertBrokerDown } from "../fleet/broker-alert.ts";
import { resumeDevStacksWhenIdle } from "../fleet/build-slots.ts";
import { noticeCapacityEdits } from "../fleet/capacity-log.ts";
import { keepDiskBeforeWork } from "../fleet/disk-before-work.ts";
import { jobsPause } from "../fleet/dispatch-pause.ts";
import { idleSessionText, sessionPresence } from "../fleet/idle-session.ts";
import { runDueFleetCheck } from "../fleet/oversight.ts";
import { alertSilentRails } from "../fleet/rail-silence.ts";
import type { RunRecord } from "../fleet/resources.ts";
import { keepSccache } from "../fleet/sccache-keep.ts";
import { alertSessionMemory } from "../fleet/session-memory.ts";
import { alertSilentSession } from "../fleet/silent-alert.ts";
import { stopOrphanedGates } from "../forge/gate-owner.ts";
import { brokerText, brokerWait } from "../harness/broker.ts";
import { choiceText } from "../harness/models.ts";
import { runHook } from "../helpers/local.ts";
import { reportUnpostedRuns } from "../jawans/adopt.ts";
import { drainQueue } from "../jawans/supervise.ts";
import { startDueCatchUpScan } from "../projects/catch-up.ts";
import { startDueWorkspacePrune } from "../projects/workspace-command.ts";
import { loadBacklog } from "../records/backlog.ts";
import { weeklyPruneReport } from "../records/prune.ts";
import { raiseHolds } from "../records/raise-holds.ts";
import { redispatchDeadRuns } from "../records/redispatch.ts";
import { surfaceStaleTasks } from "../records/stale-surface.ts";
import { holdInboxWords } from "../records/word-holds.ts";
import { startDueUpdateCheck } from "../release/update-check.ts";
import { recordTick } from "../setup/service-health.ts";
import { jobMaxMinutes, jobThinking, runHeadless, stopHeadlessRuns } from "./headless.ts";
import {
    type BegunRun,
    beginJob,
    dueJobs,
    findJob,
    finishJob,
    jobSubcommands,
    loadJobState,
    STALE_RUN_MS,
} from "./jobs.ts";
import { jobModel, limitPauseFor, noticePause } from "./limit-pause.ts";
import { dryRun as envDryRun } from "./os-scheduler.ts";
import { TICK_DEADLINE_MINUTES, TickDeadline } from "./tick-deadline.ts";
import { exitSoonAfterTick } from "./tick-exit.ts";
import { tickLog } from "./tick-log.ts";
import { exchangeMessages, keepExchanging } from "./tick-messages.ts";

/** One step of the tick: its notes go to the log; a failure is logged as `<failed>: <error>`, never stopping it. */
function logStep(failed: string, run: () => readonly string[] | string | null | undefined): void {
    try {
        const notes = run();
        for (const note of typeof notes === "string" ? [notes] : (notes ?? [])) if (note) tickLog(note);
    } catch (error) {
        tickLog(`${failed}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Record runs stuck in "running" past the stale limit as failed so their schedule resumes. A headless run whose omp
 * is still alive (its load record names a live pid) is not stale: its deadline (maxMinutes) or a stall stops it.
 */
function failStaleRuns(): string[] {
    const cutoff = now().getTime() - STALE_RUN_MS;
    const stale = Object.entries(loadJobState()).filter(([, state]) => {
        if (!state.running || new Date(state.running.startedAt).getTime() >= cutoff) return false;
        const load = readJson<RunRecord | null>(paths.runRecord(state.running.runId), null);
        return load === null || !pidAlive(load.pid);
    });
    const notes: string[] = [];
    for (const [name, state] of stale) {
        const running = state.running;
        if (!running) continue;
        try {
            const body = `Run ${running.runId} (via ${running.via}) started ${running.startedAt} and never reported a result within 3h; marked failed by the ticker.`;
            notes.push(
                `job ${name} ${running.runId}: stale, marked failed (${finishJob(name, running.runId, body, "failed")})`,
            );
        } catch (error) {
            notes.push(
                `job ${name}: could not mark stale run failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    return notes;
}

/**
 * Claim and run every job due on this machine, each in its own headless omp, and wait for all of them.
 * Claiming goes through beginJob's lock, so a job another runner already claimed is skipped, never run twice. A job
 * whose model is paused by a rate/usage limit is skipped, its window kept for one run after the reset. While a
 * maintenance STOP, a disk hold or a fleet reboot's dispatch pause holds new jobs (src/fleet/dispatch-pause.ts), or
 * omp's auth broker is down and backed off (src/harness/broker.ts), none starts; each stays due until that ends.
 */
async function runDueJobs(origin: string, watch?: TickDeadline): Promise<void> {
    const at = now();
    const machine = loadMachine();
    const due = dueJobs(at, machine);
    const pause = jobsPause();
    if (pause !== null) {
        if (due.length > 0) tickLog(`due jobs not started: ${due.map((job) => job.name).join(", ")}: ${pause.text}`);
        return;
    }
    // omp's auth broker is down (src/harness/broker.ts): no job starts before its backoff ends; each stays due.
    const broker = brokerWait(at);
    if (broker !== null) {
        if (due.length > 0)
            tickLog(`due jobs not started: ${due.map((job) => job.name).join(", ")}: ${brokerText(broker, at)}`);
        return;
    }
    const runs = due.map(async (job) => {
        const pause = limitPauseFor(job, at);
        if (pause !== null) {
            const notice = noticePause(machine, job.name, pause);
            if (notice !== null) tickLog(notice);
            return;
        }
        let begun: BegunRun;
        try {
            begun = beginJob(job.name, "headless");
        } catch (error) {
            // Another runner claimed it between our due check and begin.
            tickLog(`job ${job.name}: not started: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        tickLog(`job ${job.name} ${begun.runId}: started headless (${origin})`);
        try {
            tickLog(await runHeadless(job, begun));
        } catch (error) {
            tickLog(
                `job ${job.name} ${begun.runId}: run error: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    });
    const names = due.map((job) => job.name).join(", ");
    await (watch === undefined ? Promise.all(runs) : watch.during(`job runs (${names})`, () => Promise.all(runs)));
}

/**
 * One tick, within its deadline (src/jobs/tick-deadline.ts): null when it finished, else the step it was stuck in. A
 * tick past its deadline stops the job runs it started and is logged; its stuck step never settles, so the caller exits.
 */
export async function tick(): Promise<string | null> {
    const watch = new TickDeadline();
    try {
        const stuck = await Promise.race([tickSteps(watch).then(() => null), watch.passed]);
        if (stuck === null) return null;
        const past = `tick: past its deadline of ${TICK_DEADLINE_MINUTES} min, stuck in ${stuck}`;
        warn(past);
        const left = await stopHeadlessRuns();
        tickLog(
            `${past}; ${left.length === 0 ? "its job runs stopped" : `pid ${left.join(", ")} outlived SIGKILL`}, exiting`,
        );
        return stuck;
    } finally {
        watch.clear();
    }
}

async function tickSteps(watch: TickDeadline): Promise<void> {
    const machine = loadMachine();
    try {
        const report = weeklyPruneReport(machine);
        if (report) tickLog(report);
    } catch (error) {
        tickLog(`prune report failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        // Detached: the tick never waits on the network.
        const started = startDueUpdateCheck();
        if (started) tickLog(started);
    } catch (error) {
        tickLog(`update check failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
    await exchangeMessages(machine, watch);
    for (const note of failStaleRuns()) tickLog(note);
    // A capacity edit made without `bin/toli capacity set` (by hand, by a script) goes to logs/capacity.log as such.
    logStep("capacity edits not checked", noticeCapacityEdits);
    // Low disk never stops work: under the floor the tick starts the disk keeper detached (src/fleet/disk.ts) and goes
    // on, so a keeper slowed by a starved disk never holds up a tick. The queue drain below leaves the disk to it.
    const disk = keepDiskBeforeWork("detached");
    if (disk) tickLog(disk);
    // sccache at its cap can wedge its server and freeze every build on it: trim it and restart an idle server.
    try {
        const sccache = keepSccache(envDryRun());
        if (sccache) tickLog(sccache);
    } catch (error) {
        tickLog(`sccache check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A dev stack a killed build holder left paused (src/fleet/stack-pause.ts) is unpaused once no build holds a slot.
    try {
        resumeDevStacksWhenIdle();
    } catch (error) {
        tickLog(`dev stacks not resumed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Queued jawan runs start as slots free; the finishing run's supervisor does this too, this catches the rest.
    logStep("queued jawan runs not started", () => drainQueue({ diskKept: true }));
    // Every jawan reports to this machine's lead: a run that ended without posting its outcome is posted now.
    logStep("unreported jawan runs not posted", reportUnpostedRuns);
    // A gate whose jawans all ended is stopped by the last one's supervisor; this catches a run whose supervisor died.
    try {
        for (const note of await watch.during("orphaned gates", stopOrphanedGates)) tickLog(note);
    } catch (error) {
        tickLog(`orphaned gates not stopped: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Oversight never pauses: dead jawans re-dispatched once (records/redispatch.ts), stale tasks posted, fleet check.
    logStep("dead runs not re-dispatched", () => redispatchDeadRuns(loadBacklog().tasks));
    logStep("stale task check failed", () => surfaceStaleTasks(loadBacklog().tasks));
    // A question another machine asked for the user's word goes into the Needs-you queue (records/word-holds.ts).
    logStep("questions for the user's word not held", holdInboxWords);
    // A project whose main carries a new vX.Y.Z tag gets one catch-up jawan here (src/projects/catch-up.ts); the scan
    // fetches, so it runs detached and the tick never waits on the network.
    logStep("release catch-up scan not started", () => startDueCatchUpScan());
    // Finished task worktrees and this machine's landed local branches go every few hours (workspace-command.ts,
    // branch-prune.ts); the prune fetches, so it runs detached like the scan above.
    logStep("workspace prune not started", () => startDueWorkspacePrune(envDryRun()));
    // A worker's own holds go to its coordinator's Needs-you queue, where the user is (records/raise-holds.ts).
    logStep("holds not raised to the coordinator", raiseHolds);
    // An interactive Sardar that takes no wake leaves the inbox unread: the coordinator hears of it (silent-alert.ts).
    logStep("silent session check failed", alertSilentSession);
    // A lead session past lead.sessionMemoryGB is told once to stow and restart; toli never stops it (session-memory.ts).
    logStep("session memory check failed", alertSessionMemory);
    // A machine the others depend on, low on battery and discharging, alerts every 15 min until plugged in (battery.ts).
    logStep("battery check failed", alertLowBattery);
    // omp's auth broker down on this machine: one alert per outage, forwarded to the coordinator (broker-alert.ts).
    logStep("broker check failed", alertBrokerDown);
    // A release rail unheard for 30 minutes: one inbox item naming its held tasks and a stand-in (rail-silence.ts).
    logStep("silent rail check failed", alertSilentRails);
    try {
        const fleet = await watch.during("fleet check", runDueFleetCheck);
        if (fleet) tickLog(fleet);
    } catch (error) {
        tickLog(`fleet check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A live session that has left its wakes unread past lead.idleSessionMinutes no longer keeps the due jobs.
    const presence = sessionPresence();
    if (presence !== null && presence.idle === null) {
        tickLog(`live session pid ${presence.session.pid}: due jobs left to it`);
        return;
    }
    if (presence?.idle) tickLog(`interactive session ${idleSessionText(presence.idle)}: due jobs run headless`);
    await keepExchanging(machine, watch, runDueJobs("ticker", watch));
}

/** `toli job run <name>`: run a job once, now, headless, regardless of its schedule. */
async function runNow(argv: string[]): Promise<void> {
    const args = new Args(argv);
    args.maxPositional(1);
    const name = args.pos(0, "name");
    const job = findJob(name);
    const maxMinutes = jobMaxMinutes(job);
    const thinking = jobThinking(job);
    const begun = beginJob(name, "headless");
    out(
        `job ${name} ${begun.runId}: running headless omp ${choiceText(jobModel(job))}${thinking === null ? "" : `, thinking ${thinking}`} (${maxMinutes === null ? "no deadline" : `deadline ${maxMinutes} min`}; stopped sooner if it stalls)`,
    );
    const summary = await runHeadless(job, begun);
    tickLog(summary);
    out(summary);
    const result = loadJobState()[name]?.lastResult;
    if (result) out(result);
}

export async function jobCommand(argv: string[]): Promise<void> {
    const [sub, ...rest] = argv;
    switch (sub) {
        case "add":
            return jobSubcommands.add(rest);
        case "list":
            return jobSubcommands.list(rest);
        case "pause":
            return jobSubcommands.setEnabled(rest, false);
        case "resume":
            return jobSubcommands.setEnabled(rest, true);
        case "remove":
            return jobSubcommands.remove(rest);
        case "due":
            return jobSubcommands.due(rest);
        case "begin":
            return jobSubcommands.begin(rest);
        case "finish":
            return jobSubcommands.finish(rest);
        case "results":
            return jobSubcommands.results(rest);
        case "ack":
            return jobSubcommands.ack(rest);
        case "run":
            return runNow(rest);
        case "run-due":
            // The live session's extension starts this in the background; the OS ticker defers to it.
            new Args(rest).maxPositional(0);
            return runDueJobs("session");
        case "tick": {
            new Args(rest).maxPositional(0);
            // First, so doctor sees the scheduler still starts ticks even when this one fails (service-health.ts).
            recordTick();
            runHook("pre-tick");
            let stuck: string | null;
            try {
                stuck = await tick();
            } finally {
                runHook("post-tick");
                exitSoonAfterTick();
            }
            // A tick past its deadline still awaits its stuck step, which never settles: only exiting ends it.
            if (stuck !== null) process.exit(124);
            return;
        }
        default:
            throw new ToliError(
                "usage: toli job add|list|pause|resume|remove|due|begin|finish|run|run-due|tick|results|ack",
            );
    }
}
