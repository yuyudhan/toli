// The heavy-build slot of a project's check (a gate's recipe, a push running its pre-push hook): one slot for its whole
// run (`withBuildSlot`), or, for a project set `--slot-at-heavy-step yes` or a hook declaring
// `# toli-push-slot-at-heavy-step`, one taken at its first heavy step and held to its end (src/fleet/heavy-step-slot.ts,
// T2257, T2408).
import { closeSync, existsSync, readFileSync } from "node:fs";
import { warn } from "../core/util.ts";
import { ensureNodePreloadStub, leadBuildEnv } from "../jawans/env.ts";
import { runMinuteMs } from "../jawans/runs.ts";
import { loadProjects } from "../projects/projects.ts";
import { POLL_MS, slotHolder, takeInTurn } from "./build-queue.ts";
import {
    type HeldSlot,
    liveStackProjectAt,
    resumeDevStacksWhenIdle,
    runInSlot,
    slotSizing,
    withBuildSlot,
} from "./build-slots.ts";
import { flock, LOCK_UN } from "./cargo-lock.ts";
import { enclosingSlot } from "./enclosing-slot.ts";
import {
    clearSlotRequest,
    DEFERRED_SLOT_ENV,
    DEFERRED_SLOT_NOTE_ENV,
    deferredSlotRun,
    dropExitedStepHolds,
    slotRequestFile,
} from "./heavy-step-slot.ts";
import { idleWatch, sampleIdle } from "./idle-slots.ts";
import { pauseLiveStacks, resumeLiveStacks, whileStackInUse } from "./live-stack-pause.ts";
import { nodeHeapEnv } from "./node-heap.ts";
import { processTable, treeRunning } from "./outside-builds.ts";
import { projectAt } from "./release-priority.ts";
import { capacityWhileWaiting } from "./slot-capacity.ts";
import { pauseDevStacks } from "./stack-pause.ts";

/** The most minutes a check waiting at its first heavy step goes without saying it still waits. */
const SLOT_NOTE_MAX_MINUTES = 5;

/**
 * A pre-push hook's `# toli-push-slot-at-heavy-step` line: it runs every heavy step through `bin/toli build-slot --`
 * (or toli's cargo shim and rustc wrapper), so a push runs it without a slot and its first heavy step takes one. A hook
 * that skips its gate on a sealed pass then never queues; one that runs it still takes a slot for it (T2408).
 */
const PUSH_SLOT_AT_HEAVY_STEP = /^#\s*toli-push-slot-at-heavy-step\s*$/m;

/**
 * Run `body`, a project's check (a gate's recipe, a push running its pre-push hook), as `withBuildSlot` does: in one
 * heavy-build slot for its whole run, waiting in line only while `wanted` holds, or in the slot `borrowed` names once
 * it names one while it waits (a gate's caller inside a slot, T2948). A `project` that declares its check takes the
 * slot at its first heavy step (`project set --slot-at-heavy-step yes`) runs it under `withSlotAtHeavyStep` instead,
 * saying it still waits every third of the gate's `stallMinutes` (null: a push, no stall check), at most every
 * `SLOT_NOTE_MAX_MINUTES`, so the wait never reads as a stall; such a check is stopped by ending `body`. `project`'s
 * own stack is kept running either way (`whileStackInUse`).
 */
export async function withCheckSlot<T>(
    cwd: string,
    project: string,
    stallMinutes: number | null,
    body: (held: HeldSlot) => Promise<T>,
    wanted: () => boolean = () => true,
    borrowed: () => number | null = () => null,
): Promise<T> {
    if (!loadProjects().some((entry) => entry.name === project && entry.slotAtHeavyStep === true))
        return await withBuildSlot(cwd, project, body, wanted, borrowed);
    const noteMinutes = Math.min(SLOT_NOTE_MAX_MINUTES, (stallMinutes ?? Number.POSITIVE_INFINITY) / 3);
    return await withSlotAtHeavyStep(cwd, project, noteMinutes * runMinuteMs(), body);
}

/**
 * `command` under `withCheckSlot` (no stall check), with `env` and the slot's variables, in the slot's scope
 * (`runInSlot`): `bin/toli push` running `git push`, and so its pre-push `hook`. Resolves to its exit code. A hook that
 * declares it takes its slot at its first heavy step (PUSH_SLOT_AT_HEAVY_STEP) runs without one under
 * `withSlotAtHeavyStep`, so a hook that skips its gate on a sealed pass never queues (T2408). So does a hook of a `push
 * --gate` whose gate just passed on the pushed tree (`gatePassed`) and which asks `gate check`: its gate step skips,
 * and the push never waits again for the slot the gate held (T28). Its other steps run with toli's build variables
 * (`leadBuildEnv`: the cargo shim first on PATH, the rustc wrapper, the Node preload), so a heavy step it still runs,
 * even a cargo reached through `just`, takes the push's slot at that step.
 */
export async function runCheckInSlot(
    cwd: string,
    project: string,
    hook: string,
    command: string[],
    env: Record<string, string>,
    gatePassed: boolean,
): Promise<number> {
    const noteEveryMs = SLOT_NOTE_MAX_MINUTES * runMinuteMs();
    if (gatePassed) {
        warn(
            `toli: the gate passed on the pushed tree, so the pre-push hook ${hook} takes a heavy-build slot only at a ` +
                "heavy step it still runs",
        );
        const build = leadBuildEnv(process.env, slotSizing().capacity.cargoJobs, ensureNodePreloadStub());
        return await withSlotAtHeavyStep(cwd, project, noteEveryMs, (held) =>
            runInSlot(command, { ...env, ...build, ...held.env }, held.scope),
        );
    }
    const body = (held: HeldSlot) => runInSlot(command, { ...env, ...held.env }, held.scope);
    if (!PUSH_SLOT_AT_HEAVY_STEP.test(readFileSync(hook, "utf8"))) return await withCheckSlot(cwd, project, null, body);
    warn(`toli: the pre-push hook ${hook} takes a heavy-build slot only at its first heavy step, if it reaches one`);
    return await withSlotAtHeavyStep(cwd, project, noteEveryMs, body);
}

/**
 * Run `body`, a check whose heavy steps go through `bin/toli build-slot` (src/fleet/heavy-step-slot.ts), without a
 * slot: it gets this process's pid as TOLI_DEFERRED_SLOT, `noteEveryMs` as TOLI_DEFERRED_SLOT_NOTE_MS (a heavy step
 * waiting for the slot says it still waits that often, on its own output, so neither the gate's stall check nor a
 * watchdog inside the check reads the wait as a hang, T643) and the Node heap cap a slot's build gets (`nodeHeapEnv`,
 * so a test runner and its workers keep it), and no scope, so its cheap steps run at once. Once a heavy step asks for
 * the slot, this process waits in line for one (saying so once), pauses the stacks as
 * `withBuildSlot` does and holds the slot, dropping each step cargo's held record once that cargo exits
 * (`dropExitedStepHolds`), until `body` ends or everything below this process has run nothing for the idle window
 * (T982: a push held its slot through its hook's idle phases and `git push` talking to the remote while builds queued
 * behind it). Then it gives the slot back, and its next heavy step asks for one again. A check that never reaches a
 * heavy step, or fails before one, never queues. Inside a slot already, in a live-stack project's checkout or without
 * flock(2) it runs as `withBuildSlot` does; inside another such check, its heavy steps take that check's slot.
 */
async function withSlotAtHeavyStep<T>(
    cwd: string,
    stackUser: string | null,
    noteEveryMs: number,
    body: (held: HeldSlot) => Promise<T>,
): Promise<T> {
    if (deferredSlotRun() !== null) return await whileStackInUse(stackUser, () => body({ env: {}, scope: null }));
    const lock = flock();
    if (lock === null || enclosingSlot() !== null || liveStackProjectAt(cwd) !== null)
        return await withBuildSlot(cwd, stackUser, body);
    const { memoryMaxMB } = slotSizing(stackUser ?? projectAt(cwd));
    const run = process.pid;
    clearSlotRequest(run);
    const state: { ended: boolean; held: { index: number; fd: number } | null } = { ended: false, held: null };
    const giveBack = (): void => {
        if (state.held === null) return;
        lock(state.held.fd, LOCK_UN);
        closeSync(state.held.fd);
        state.held = null;
        resumeLiveStacks();
        resumeDevStacksWhenIdle();
    };
    const serve = (async (): Promise<void> => {
        while (!state.ended) {
            while (!state.ended && !existsSync(slotRequestFile(run))) await Bun.sleep(POLL_MS);
            if (state.ended) return;
            state.held = await takeInTurn(
                capacityWhileWaiting(slotSizing().capacity),
                lock,
                slotHolder(cwd),
                run,
                () => !state.ended,
            );
            if (state.held === null) return;
            pauseDevStacks();
            pauseLiveStacks();
            const watch = idleWatch();
            let idle = false;
            while (!state.ended && !idle) {
                dropExitedStepHolds(run);
                await Bun.sleep(POLL_MS);
                idle = sampleIdle(watch, String(run), treeRunning(processTable(), run, false));
            }
            if (state.ended) return;
            // Clear the request before the slot goes, so a step that finds the slot gone asks again and is heard.
            clearSlotRequest(run);
            giveBack();
        }
    })();
    try {
        const env = {
            [DEFERRED_SLOT_ENV]: String(run),
            [DEFERRED_SLOT_NOTE_ENV]: String(noteEveryMs),
            ...nodeHeapEnv(process.env, memoryMaxMB),
        };
        return await whileStackInUse(stackUser, () => body({ env, scope: null }));
    } finally {
        state.ended = true;
        await serve;
        clearSlotRequest(run);
        giveBack();
    }
}
