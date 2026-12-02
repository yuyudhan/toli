// Heavy-build slots: at most `capacity.buildSlots` heavy commands (cargo build, test, clippy, ...) run at once on this
// machine, each with `capacity.cargoJobs` compile jobs, so together they use about every core; the rest wait their
// turn, first come first served. A slot is a flock(2) on state/build-slots/<n>.lock that `bin/toli build-slot` holds
// while its command runs, so a holder that dies, however it dies, frees its slot; the lock files themselves stay (one
// per slot number ever used), only their flock says a slot is busy. A waiter holds a numbered ticket in
// state/build-slots/queue/ (also a flock, so a waiter that dies leaves the line with it), and only the oldest live
// ticket may take a free slot. Jawans reach it through the cargo shim in bin/shims, first on their PATH
// (src/jawans/env.ts), and through toli's rustc wrapper (bin/shims/toli-rustc-wrapper, their `RUSTC_WRAPPER`), which
// catches a cargo that bypassed the shim: its `rustc -vV` probe waits until a detached holder holds a slot for that
// cargo until it exits (src/fleet/cargo-slot.ts). A gate's runner (src/forge/gate.ts) and `bin/toli push` with a
// pre-push hook (src/forge/forge.ts) hold one for their whole run, so a project's push check gets one slot's share even
// when it calls cargo directly; a project that declares its check takes the slot at its first heavy step runs its
// cheap steps without one and holds one from that step to the check's end (src/fleet/check-slot.ts,
// src/fleet/heavy-step-slot.ts). On Linux with a user manager each build (and each such push check) runs in its own
// systemd scope capped at `capacity.buildMemoryMax` (src/jawans/scope.ts), so an OOM kill takes the build, not the
// session that started it, and a Node tool in it gets a heap cap that fits there (`nodeHeapEnv`). A project's dev
// containers that rebuild on save are paused or stopped while any slot is held (src/fleet/stack-pause.ts); every
// live-stack project's stack, while any heavy build runs (src/fleet/live-stack-pause.ts); never the stack of the
// project a command in a slot tests against (`stackUserOf`): a paused backend accepts a request and never answers it.
// While a release-priority project's release run runs, other projects' builds wait for it before joining the line
// (src/fleet/release-priority.ts).
import { closeSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename, join } from "node:path";
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { run, ToliError, warn } from "../core/util.ts";
import { rustcWrapperEnv, slotShareEnv } from "../jawans/env.ts";
import { type Argv, inBuildScope } from "../jawans/scope.ts";
import { stopTree } from "../jawans/stop.ts";
import { loadProjects } from "../projects/projects.ts";
import { slotWaiters } from "./build-line.ts";
import { buildMemoryNeed, slotMemoryMB } from "./build-memory.ts";
import { checkBuildPlace } from "./build-place.ts";
import { busyBuildSlots, slotHolder, takeInTurn } from "./build-queue.ts";
import { flock, LOCK_UN } from "./cargo-lock.ts";
import { holdForCargo, slotForCargo } from "./cargo-slot.ts";
import { enclosingSlot, slotMarker } from "./enclosing-slot.ts";
import { DEFERRED_SLOT_ENV, deferredSlotRun, slotFromRun } from "./heavy-step-slot.ts";
import { waitForLentBuilds } from "./lent-slots.ts";
import { resumeAbandonedLiveStacks, whileLiveStacksPaused, whileStackInUse } from "./live-stack-pause.ts";
import { checkNotLongLived } from "./long-lived-command.ts";
import { priorityReleaseRunning, projectAt, realOrNull, within } from "./release-priority.ts";
import { type Capacity, capacityFor } from "./resources.ts";
import { capacityWhileWaiting } from "./slot-capacity.ts";
import { pauseDevStacks, resumeDevStacks } from "./stack-pause.ts";

export const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** The share of the RAM each heavy build's default memory cap is: 58%, 18 GB of 31 GB, enough for a 10 GB link. */
const BUILD_MEMORY_SHARE = 0.58;
/** The MB a default cap leaves for the system and one project's test stack, where that still leaves half the RAM. */
const BUILD_MEMORY_RESERVE_MB = 6144;
/** The share of a build's memory cap one Node process's heap may take (`--max-old-space-size`). */
const NODE_HEAP_SHARE = 0.5;
const NODE_HEAP_FLAG = /--max[-_]old[-_]space[-_]size\b/;
const MB = 1024 * 1024;

/**
 * Unpause the dev stacks a build paused (src/fleet/stack-pause.ts) once no command holds a slot and none waits for
 * one, and resume each live stack whose builds all died (src/fleet/live-stack-pause.ts): called after a holder freed
 * its slot, and by the minute tick for a stack a killed holder left paused.
 */
export function resumeDevStacksWhenIdle(): void {
    resumeAbandonedLiveStacks();
    const lock = flock();
    if (lock === null) return;
    resumeDevStacks(() => busyBuildSlots() === 0 && !slotWaiters(lock, priorityReleaseRunning));
}

/**
 * `capacity.buildMemoryMax`: the MB each heavy build's scope may use (0: no cap). Default: `BUILD_MEMORY_SHARE` of
 * `totalMB`, but at most `totalMB - BUILD_MEMORY_RESERVE_MB` (never below half of `totalMB`), so the system and one
 * test stack stay alive beside a build at its cap. It is not split over the slots: builds rarely peak together, and a
 * link step needs most of the cap at once.
 */
export function buildMemoryMaxMB(machine: Machine, totalMB: number): number {
    const raw = machine.capacity?.buildMemoryMax;
    if (raw === undefined) {
        const ceiling = Math.max(totalMB - BUILD_MEMORY_RESERVE_MB, Math.floor(totalMB / 2));
        return Math.min(Math.floor(totalMB * BUILD_MEMORY_SHARE), ceiling);
    }
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
        throw new ToliError("config/machine.json capacity.buildMemoryMax must be a non-negative integer (MB)");
    }
    return raw;
}

/**
 * `NODE_OPTIONS` capping each Node process's heap at `NODE_HEAP_SHARE` of a build's memory cap `memoryMaxMB`, added to
 * the caller's `base` options; none when there is no cap or the caller set a heap size of its own. Node sizes its heap
 * from the machine's RAM, not the build's cap, so uncapped it grows until the cap's OOM kill takes it.
 */
export function nodeHeapEnv(base: Record<string, string | undefined>, memoryMaxMB: number): Record<string, string> {
    const options = (base.NODE_OPTIONS ?? "").trim();
    if (memoryMaxMB === 0 || NODE_HEAP_FLAG.test(options)) return {};
    const cap = `--max-old-space-size=${Math.max(1, Math.floor(memoryMaxMB * NODE_HEAP_SHARE))}`;
    return { NODE_OPTIONS: options === "" ? cap : `${options} ${cap}` };
}

/** Where a build runs: its slot's number (0 without a slot) and its scope's memory cap in MB (0: none). */
export type BuildScope = { slot: number; memoryMaxMB: number };

/** What a command run in a slot gets: the variables to add to its environment, and its scope (null: none). */
export type HeldSlot = { env: Record<string, string>; scope: BuildScope | null };

/** After a termination signal, how long a command run in a slot and everything it started get before SIGKILL. */
const FORWARD_STOP_GRACE_MS = 10_000;

/**
 * Spawn `argv` with this process's stdio plus `env`, stopping it and everything it started on a termination signal:
 * its exit code (a child ended by a signal resolves to 128 + its number, as a shell reports it) and whether a signal
 * came meanwhile. A signal stops the child's whole tree (stopTree: SIGTERM, SIGKILL after the grace), not the child
 * alone, so what the child started (a pre-push hook under `git push`, a test runner under `just`) never runs on
 * orphaned once the child is gone; the child gets the signal itself too.
 */
async function spawnForwarding(
    argv: string[],
    env: Record<string, string>,
): Promise<{ code: number; signalled: boolean }> {
    const child = Bun.spawn(argv, {
        env: { ...process.env, ...env },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
    });
    const spawnedAtMs = Date.now();
    let signalled = false;
    const stopping: Promise<number[]>[] = [];
    const handlers = FORWARDED_SIGNALS.map(
        (signal) =>
            [
                signal,
                () => {
                    signalled = true;
                    // The tree is read before the child gets the signal: once it is gone, its children are orphans
                    // no parent pid leads to any more. A reaped child's pid may be someone else's: never signalled.
                    if (stopping.length === 0 && child.exitCode === null && child.signalCode === null)
                        stopping.push(
                            stopTree({ pid: child.pid, spawnedAtMs }, FORWARD_STOP_GRACE_MS, { unreaped: true }),
                        );
                    if (signal !== "SIGTERM") child.kill(signal);
                },
            ] as const,
    );
    for (const [signal, handler] of handlers) process.on(signal, handler);
    try {
        const code = await child.exited;
        await Promise.all(stopping);
        return { code, signalled };
    } finally {
        for (const [signal, handler] of handlers) process.off(signal, handler);
    }
}

/**
 * A command to start in a held slot's scope: the argv and extra environment to spawn, `scopeFailed`, to ask once it
 * exited whether systemd-run never made the scope (so the command never ran), and `stopSccache`, to call once it
 * exited, which stops the sccache server the command started on its scope's own socket (`stopBuildSccache`).
 */
export type ScopeLaunch = {
    argv: Argv;
    env: Record<string, string>;
    scopeFailed: () => boolean;
    stopSccache: () => void;
};

/** How long `sccache --stop-server` may take: the server finishes the compiles in flight first. */
const SCCACHE_STOP_TIMEOUT_MS = 60_000;

/**
 * Stop the sccache server a build started on its scope's own socket (`socket`, src/jawans/scope.ts `inBuildScope`)
 * and remove the socket file: no socket, no server. The client asked is the build's chained rustc wrapper when that is
 * sccache (`rustcWrapperEnv`), else sccache on PATH. A server already gone, or one no client reaches, is left alone:
 * a server that lingers lives in the build's own scope and ends at its idle timeout.
 */
function stopBuildSccache(socket: string): void {
    if (!existsSync(socket)) return;
    const next = rustcWrapperEnv(process.env).TOLI_RUSTC_WRAPPER_NEXT;
    const client = basename(next) === "sccache" ? next : "sccache";
    run([client, "--stop-server"], { env: { SCCACHE_SERVER_UDS: socket }, timeoutMs: SCCACHE_STOP_TIMEOUT_MS });
    rmSync(socket, { force: true });
}

/**
 * Start `argv` in its own systemd scope for `scope` where the host has one (src/jawans/scope.ts `inBuildScope`), else
 * unchanged. Inside the scope `/bin/sh` creates this process's `state/build-slots/scope-<pid>.started` marker and execs
 * the command; `scopeFailed` reads and removes it.
 */
export function launchInScope(scope: BuildScope | null, argv: Argv): ScopeLaunch {
    const unscoped: ScopeLaunch = { argv, env: {}, scopeFailed: () => false, stopSccache: () => {} };
    if (scope === null) return unscoped;
    mkdirSync(paths.buildSlotsDir(), { recursive: true });
    const startedFile = join(paths.buildSlotsDir(), `scope-${process.pid}.started`);
    rmSync(startedFile, { force: true });
    const scoped = inBuildScope(scope.slot, scope.memoryMaxMB, argv, startedFile);
    if (scoped === null) return unscoped;
    return {
        argv: scoped.argv,
        env: scoped.env,
        scopeFailed: () => {
            const started = existsSync(startedFile);
            rmSync(startedFile, { force: true });
            return !started;
        },
        stopSccache: () => stopBuildSccache(scoped.sccacheSocket),
    };
}

/** The one warning line before a command whose scope systemd-run could not make runs again without it. */
export function scopeFailedWarning(code: number): string {
    return `toli: systemd-run could not start the build's scope (exit ${code}), running it without a memory cap`;
}

/**
 * Run `command` with this process's stdio plus `env`, passing termination signals on; resolves to its exit code.
 * With `scope` it runs in its own systemd scope where the host has one (`launchInScope`). When systemd-run is there
 * but cannot make the scope (no user session bus over ssh, no lingering), the command never started: it runs once
 * more without a scope, after one warning line. A command that ran keeps its own exit code.
 */
export async function runInSlot(
    command: string[],
    env: Record<string, string>,
    scope: BuildScope | null,
): Promise<number> {
    const [program, ...args] = command;
    if (program === undefined) throw new ToliError("usage: bin/toli build-slot -- <command...>");
    const resolved = program.includes("/") ? program : Bun.which(program, { PATH: process.env.PATH ?? "" });
    if (!resolved) {
        warn(`toli: ${program}: command not found`);
        return 127;
    }
    const argv: Argv = [resolved, ...args];
    const launch = launchInScope(scope, argv);
    const run = await spawnForwarding(launch.argv, { ...launch.env, ...env });
    launch.stopSccache();
    if (!launch.scopeFailed() || run.signalled) return run.code;
    warn(scopeFailedWarning(run.code));
    return (await spawnForwarding(argv, env)).code;
}

/**
 * The live-stack project (docs/projects.md "Live-stack mode") whose checkout `cwd` lies in, or null: the machine's
 * one build there is its running stack's, so a build started in it (a lead's native subagent's, through the shim)
 * skips the slots, as that project's `bin/toli spawn` jawans do by running without the shim.
 */
export function liveStackProjectAt(cwd: string): string | null {
    const here = realOrNull(cwd);
    if (here === null) return null;
    const project = loadProjects().find(
        (candidate) => candidate.liveStack === true && within(here, paths.projectDir(candidate.name)),
    );
    return project?.name ?? null;
}

/**
 * The project whose stack `command`, started in `cwd`, uses (`whileStackInUse`): the project whose clone or task
 * worktree `cwd` lies in, unless the command is cargo (a compile, the reason stacks pause). Its other commands (browser
 * tests, a recipe running them) talk to its local stack, which must answer them (T1492).
 */
export function stackUserOf(cwd: string, command: string[]): string | null {
    return /^cargo(-[\w-]+)?$/.test(basename(command[0] ?? "")) ? null : projectAt(cwd);
}

/**
 * This machine's slots, compile jobs per slot and each build's memory cap in MB (0: none), raised to the build memory
 * need of `project` (null: none registered), or refused when this machine cannot give it (src/fleet/build-memory.ts).
 */
export function slotSizing(project: string | null = null): { capacity: Capacity; memoryMaxMB: number } {
    // Readable before `init`: an uninitialised machine gets the default slots, never a failed build.
    const machine: Machine = hasMachine() ? loadMachine() : { name: "", role: "coordinator" };
    const capacity = capacityFor(machine, availableParallelism());
    const totalMB = Math.floor(totalmem() / MB);
    const box = { capMB: buildMemoryMaxMB(machine, totalMB), totalMB, floorMB: capacity.minMemAvailableMB };
    return { capacity, memoryMaxMB: slotMemoryMB(box, buildMemoryNeed(project)) };
}

/**
 * Run `body` in a heavy-build slot, waiting (never failing) in arrival order while every slot is busy; `body` gets
 * `slotShareEnv`, `nodeHeapEnv` and `slotMarker` (`TOLI_BUILD_SLOT`, the slot's number, and its holder), and the
 * slot's scope. Inside a slot already (`enclosingSlot`) it runs at once with only that slot's `slotMarker` set, so a
 * nested build never waits on its own slot; with `cwd` in a live-stack project's checkout it runs at once without a
 * slot or scope, still at one slot's share. A heavy step of a check run without a slot (`deferredSlotRun`,
 * src/fleet/heavy-step-slot.ts) takes that run's slot instead, waiting until the run holds it, and runs in it at one
 * slot's share in its own scope. Every live-stack project's stack auto-rebuild and every declared dev stack is paused
 * while it runs (`whileLiveStacksPaused`, `pauseDevStacks`), except the stack of `stackUser` (null: none), the project
 * whose local stack `body`'s command uses, which is kept running (`whileStackInUse`). While it waits in line,
 * `borrowed` may name a slot held for a process that waits on `body` (a gate's caller inside a slot, T2948): it then
 * leaves the line and runs in that slot as a nested build does. Its scope is sized for the project of `stackUser`, else
 * of `cwd` (`slotSizing`), and a build that project's need does not fit here is refused before it waits or starts.
 */
export async function withBuildSlot<T>(
    cwd: string,
    stackUser: string | null,
    body: (held: HeldSlot) => Promise<T>,
    wanted: () => boolean = () => true,
    borrowed: () => number | null = () => null,
): Promise<T> {
    const run = deferredSlotRun();
    const runSlot = run === null ? null : await slotFromRun(run);
    const enclosing = runSlot === null ? enclosingSlot() : null;
    if (enclosing !== null) {
        await waitForLentBuilds(enclosing);
        return await body({ env: slotMarker(enclosing), scope: null });
    }
    const { capacity, memoryMaxMB } = slotSizing(stackUser ?? projectAt(cwd));
    const share: Record<string, string> = { ...slotShareEnv(process.env, capacity.cargoJobs) };
    const capped = { ...share, ...nodeHeapEnv(process.env, memoryMaxMB) };
    if (runSlot !== null) {
        // The run holds the slot and pauses the stacks; a build this step starts rides on the step's slot.
        await waitForLentBuilds(runSlot);
        const env = { ...capped, ...slotMarker(runSlot), [DEFERRED_SLOT_ENV]: "" };
        return await body({ env, scope: { slot: runSlot, memoryMaxMB } });
    }
    const unslotted = (held: HeldSlot): Promise<T> =>
        whileStackInUse(stackUser, () => whileLiveStacksPaused(() => body(held)));
    if (liveStackProjectAt(cwd) !== null) return await unslotted({ env: share, scope: null });
    const lock = flock();
    if (lock === null) {
        warn("toli: flock(2) unavailable, running without a heavy-build slot");
        return await unslotted({ env: capped, scope: { slot: 0, memoryMaxMB } });
    }
    const lent: { slot: number | null } = { slot: null };
    const stillWaiting = (): boolean => {
        if (!wanted()) return false;
        lent.slot = borrowed();
        return lent.slot === null;
    };
    const held = await takeInTurn(capacityWhileWaiting(capacity), lock, slotHolder(cwd), process.pid, stillWaiting);
    if (held === null) {
        if (lent.slot === null) throw new ToliError("toli: stopped waiting for a heavy-build slot");
        warn(`toli: runs in heavy-build slot ${lent.slot} of a caller waiting on it, instead of waiting in line`);
        await waitForLentBuilds(lent.slot);
        return await body({ env: { ...capped, ...slotMarker(lent.slot) }, scope: null });
    }
    try {
        const slot = held.index + 1;
        const env = { ...capped, ...slotMarker(slot, process.pid) };
        return await whileStackInUse(stackUser, () => {
            pauseDevStacks();
            return whileLiveStacksPaused(() => body({ env, scope: { slot, memoryMaxMB } }));
        });
    } finally {
        lock(held.fd, LOCK_UN);
        closeSync(held.fd);
        resumeDevStacksWhenIdle();
    }
}

/** A pid flag's value: a positive integer. */
function pidFlag(value: string, flag: string): number {
    const pid = Number(value);
    if (!Number.isInteger(pid) || pid <= 0) throw new ToliError(`${flag} must be a pid, got "${value}"`);
    return pid;
}

/**
 * `bin/toli build-slot -- <command...>`: refuse a long-running dev server or watcher (`checkNotLongLived`, which would
 * hold the slot until stopped) and a build outside the places toli knows (`checkBuildPlace`, AGENTS.md rule 5), then
 * run the command in a heavy-build slot (`withBuildSlot`), in its own memory-capped systemd scope where
 * the host has one; a nested one stays in its parent's scope. `--cargo <pid>` and `--hold <pid> [--keep-stacks]
 * [--place <n>]` are toli's rustc wrapper's (`slotForCargo`, `holdForCargo`); `--runner <pid>` is toli's Node
 * preload's, as a Node test runner starts, and returns at once without a slot: only cargo/Rust builds take one
 * (T3257). Those three name a process already running and take no command: one given after `--` is refused, never
 * silently dropped.
 */
export async function buildSlotCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { values: ["cargo", "hold", "cwd", "runner", "place"], booleans: ["keep-stacks"] });
    args.maxPositional(0);
    const command = args.rest;
    const holding = ["cargo", "runner", "hold"].find((flag) => args.str(flag) !== undefined);
    if (holding !== undefined && command.length > 0)
        throw new ToliError(
            `usage: bin/toli build-slot --${holding} <pid> takes no command (build-slot -- <command...>)`,
        );
    const cargo = args.str("cargo");
    if (cargo !== undefined) return await slotForCargo(pidFlag(cargo, "--cargo"));
    const runner = args.str("runner");
    if (runner !== undefined) {
        pidFlag(runner, "--runner");
        return 0;
    }
    const hold = args.str("hold");
    if (hold !== undefined) {
        const place = args.str("place");
        if (place !== undefined && !/^\d+$/.test(place))
            throw new ToliError(`--place must be a number in line, got "${place}"`);
        return await holdForCargo(
            pidFlag(hold, "--hold"),
            args.str("cwd") ?? process.cwd(),
            args.bool("keep-stacks"),
            place === undefined ? null : Number(place),
        );
    }
    if (command.length === 0) throw new ToliError("usage: bin/toli build-slot -- <command...>");
    checkNotLongLived(command);
    checkBuildPlace(process.cwd(), command);
    const stackUser = stackUserOf(process.cwd(), command);
    return await withBuildSlot(process.cwd(), stackUser, ({ env, scope }) => runInSlot(command, env, scope));
}
