// A heavy-build slot for a cargo that bypassed toli's cargo shim (src/fleet/build-slots.ts): something put another
// cargo ahead of the shim on PATH (a login profile, a harness's shell snapshot, git's exec path in a hook). toli's
// rustc wrapper (bin/shims/toli-rustc-wrapper, a jawan's `RUSTC_WRAPPER`, src/jawans/env.ts) runs on such a cargo's
// `rustc -vV` probe, outside any slot, as `bin/toli build-slot --cargo <cargo pid>`: it starts a detached holder
// (`build-slot --hold <cargo pid> --cwd <its directory>`) that waits in line, takes a slot for that cargo (recording
// that directory and the cargo's CARGO_TARGET_DIR for the disk keeper) and writes
// state/build-slots/cargo-<pid>.held, and returns once it holds. Only the probe waits: cargo runs it before it takes
// its build folder's lock, and a later rustc call that waited for a slot under that lock would deadlock with a build
// in the slot waiting for the lock. The wrapper finds the holder of later rustc calls (of that cargo, of a cargo it
// starts, of its build scripts) through the process ancestry. The holder frees the slot once the cargo exits or is
// killed, and a killed holder frees it with its flock.
import { spawn as spawnChild } from "node:child_process";
import { closeSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ancestry } from "../core/ancestry.ts";
import { bunCommand } from "../core/bun-argv.ts";
import { paths } from "../core/paths.ts";
import { pidAlive, run, warn, writeTextAtomic } from "../core/util.ts";
import { placeInLine } from "./build-line.ts";
import {
    buildsOutsideSlots,
    busyBuildSlots,
    busySlots,
    heldByText,
    POLL_MS,
    slotHolder,
    takeInTurn,
} from "./build-queue.ts";
import { FORWARDED_SIGNALS, liveStackProjectAt, resumeDevStacksWhenIdle } from "./build-slots.ts";
import { type Flock, flock, LOCK_EX, LOCK_NB, LOCK_UN } from "./cargo-lock.ts";
import { enclosingSlot } from "./enclosing-slot.ts";
import { deferredSlotRun, slotFromRun } from "./heavy-step-slot.ts";
import { idleWatch, sampleIdle } from "./idle-slots.ts";
import { waitForLentBuilds } from "./lent-slots.ts";
import { pauseLiveStacks, resumeLiveStacks } from "./live-stack-pause.ts";
import { heldCargoSlot, heldFile, holderHolds, processTable, treeRunning } from "./outside-builds.ts";
import { priorityReleaseAhead, priorityReleaseText } from "./release-priority.ts";
import { capacityWhileWaiting, machineCapacity } from "./slot-capacity.ts";
import { pauseDevStacks } from "./stack-pause.ts";

/** This checkout's CLI (not paths.toliBin(): TOLI_ROOT may point the data elsewhere, as in tests). */
const TOLI_SCRIPT = resolve(import.meta.dir, "..", "..", "bin", "toli");
/** How often a cargo's `rustc -vV` probe looks again for the holder of its slot. */
const HOLDER_POLL_MS = 100;
/** Flocked by the one holder of a cargo's slot while it waits for and holds it, and holding that holder's pid. */
const claimFile = (cargoPid: number): string => join(paths.buildSlotsDir(), `cargo-${cargoPid}.claim`);
const HOLDER_FILE = /^cargo-(\d+)\.(held|claim)$/;

/** The heavy cargo commands, the same list as bin/shims/cargo's: they run in a slot, every other one runs at once. */
const HEAVY_CARGO: Readonly<Record<string, true>> = {
    build: true,
    b: true,
    check: true,
    c: true,
    test: true,
    t: true,
    clippy: true,
    nextest: true,
    run: true,
    r: true,
    bench: true,
    doc: true,
    d: true,
    install: true,
    rustc: true,
    rustdoc: true,
};
/** Cargo's global options that take a value, skipped when looking for the subcommand. */
const CARGO_VALUE_OPTIONS: Readonly<Record<string, true>> = {
    "--color": true,
    "--config": true,
    "--explain": true,
    "-C": true,
    "-Z": true,
};

/** Whether a cargo command line runs a heavy command: its first word that is not `+toolchain` or a global option. */
function heavyCargo(argv: string[]): boolean {
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i] as string;
        if (arg === "--") return false;
        if (Object.hasOwn(CARGO_VALUE_OPTIONS, arg)) i++;
        else if (!arg.startsWith("+") && !arg.startsWith("-")) return Object.hasOwn(HEAVY_CARGO, arg);
    }
    return false;
}

/** A process's command line as `ps` reports it, split on spaces; empty when it is gone. */
function processArgv(pid: number): string[] {
    const result = run(["ps", "-ww", "-o", "args=", "-p", String(pid)], { timeoutMs: 5000 });
    const line = result.code === 0 ? result.stdout.trim() : "";
    return line === "" ? [] : line.split(/\s+/);
}

/** A process's parent pid, or 0 when it is gone. */
function parentPid(pid: number): number {
    const result = run(["ps", "-o", "ppid=", "-p", String(pid)], { timeoutMs: 5000 });
    const ppid = result.code === 0 ? Number(result.stdout.trim()) : 0;
    return Number.isInteger(ppid) ? ppid : 0;
}

/**
 * The cargo whose run a slot is for: `cargoPid` when it runs a heavy command, climbing through each parent that is a
 * cargo (or a cargo subcommand binary) running a heavy command too, so the slot spans the outer command's whole run:
 * `cargo nextest run` (cargo-nextest) runs `cargo test --no-run` and then the test binaries itself, which a slot held
 * only for the inner cargo would leave outside. Null when `cargoPid` runs no heavy command. The cargo binary itself,
 * or an interpreter running a cargo script (`/bin/sh /path/to/cargo build`).
 */
function heavyCargoRun(cargoPid: number): number | null {
    let chosen: number | null = null;
    for (let pid = cargoPid, depth = 0; pid > 1 && depth < 16; pid = parentPid(pid), depth++) {
        const argv = processArgv(pid);
        const at = argv.slice(0, 2).findIndex((word) => /^cargo(-[\w-]+)?$/.test(basename(word)));
        if (at < 0 || !heavyCargo(argv.slice(at))) break;
        chosen = pid;
    }
    return chosen;
}

/** Whether some process flocks `cargoPid`'s claim file: a holder waiting for or holding its slot. */
function claimed(cargoPid: number, lock: Flock): boolean {
    let fd: number;
    try {
        fd = openSync(claimFile(cargoPid), "r");
    } catch {
        return false;
    }
    try {
        if (lock(fd, LOCK_EX | LOCK_NB) !== 0) return true;
        lock(fd, LOCK_UN);
        return false;
    } finally {
        closeSync(fd);
    }
}

/**
 * Whether `cargoPid`'s holder has taken a slot (a busy slot's lock file records the pid its claim file holds) before it
 * says so in `cargo-<pid>.held`, which it writes only once it has paused the stacks.
 */
function holderTookSlot(cargoPid: number): boolean {
    let holder: number;
    try {
        holder = Number(readFileSync(claimFile(cargoPid), "utf8").trim());
    } catch {
        return false;
    }
    return holder > 0 && busySlots().some((slot) => slot.pid === holder);
}

/** Remove the held and claim files of holders that are gone (a SIGKILLed holder cannot remove its own). */
function sweepHolderFiles(lock: Flock): void {
    for (const name of readdirSync(paths.buildSlotsDir())) {
        const match = HOLDER_FILE.exec(name);
        if (match === null) continue;
        const cargoPid = Number(match[1]);
        const stale = match[2] === "held" ? !holderHolds(cargoPid) : !claimed(cargoPid, lock) && !pidAlive(cargoPid);
        if (stale) rmSync(join(paths.buildSlotsDir(), name), { force: true });
    }
}

/**
 * `bin/toli build-slot --hold <pid> --cwd <dir> [--keep-stacks] [--place <n>]` (detached, started by `slotForProcess`):
 * the one holder of that cargo's (or test runner's) slot, recorded as building in `cwd` into this environment's
 * CARGO_TARGET_DIR (the cargo's, inherited). It waits in line at `place` (the number `slotForProcess` took as the
 * process asked, T982; a number of its own without one), holds the slot while the process lives and frees it once
 * it exits, or when it is itself stopped, however (a flock dies with its process). A cargo's slot pauses the dev and
 * live stacks as every compile does; a test runner's (`keepStacks`) leaves them running, since its tests may talk to
 * them (a paused backend accepts a request and never answers it). A test runner's slot is also freed once the runner
 * and everything below it have run nothing for the idle window (T2668: a Vitest run sat on its slot 13 minutes running
 * nothing); the runner then goes on outside any slot, and a build it starts later takes a slot of its own. A process
 * already inside a slot (`enclosingSlot` of that process) runs in that slot: its holder takes nothing and returns at
 * once, never queueing behind the slot its own ancestor holds.
 */
export async function holdForCargo(
    cargoPid: number,
    cwd: string,
    keepStacks = false,
    place: number | null = null,
): Promise<number> {
    const lock = flock();
    if (lock === null) return 1;
    if (enclosingSlot(cargoPid) !== null) return 0;
    mkdirSync(paths.buildSlotsDir(), { recursive: true });
    const claimFd = openSync(claimFile(cargoPid), "a");
    if (lock(claimFd, LOCK_EX | LOCK_NB) !== 0) {
        closeSync(claimFd); // Another holder has it.
        return 0;
    }
    try {
        ftruncateSync(claimFd, 0);
        writeSync(claimFd, `${process.pid}\n`);
    } catch {
        // A full disk: its waiter may then say it waits while this holder pauses the stacks.
    }
    sweepHolderFiles(lock);
    const capacity = capacityWhileWaiting(machineCapacity());
    const held = await takeInTurn(capacity, lock, slotHolder(cwd), cargoPid, () => pidAlive(cargoPid), place);
    const release = (): void => {
        rmSync(heldFile(cargoPid), { force: true });
        if (held !== null) {
            lock(held.fd, LOCK_UN);
            closeSync(held.fd);
            if (!keepStacks) {
                resumeLiveStacks();
                resumeDevStacksWhenIdle();
            }
        }
        rmSync(claimFile(cargoPid), { force: true });
        closeSync(claimFd);
    };
    if (held === null) {
        release();
        return 0;
    }
    for (const signal of FORWARDED_SIGNALS)
        process.on(signal, () => {
            release();
            process.exit(0);
        });
    if (!keepStacks) {
        pauseDevStacks();
        pauseLiveStacks();
    }
    writeTextAtomic(heldFile(cargoPid), `${process.pid} ${held.index + 1}\n`);
    const watch = idleWatch();
    while (pidAlive(cargoPid)) {
        await Bun.sleep(POLL_MS);
        if (keepStacks && sampleIdle(watch, String(cargoPid), treeRunning(processTable(), cargoPid, true))) break;
    }
    release();
    return 0;
}

/**
 * `bin/toli build-slot --cargo <cargo pid>` (bin/shims/toli-rustc-wrapper, on a cargo's `rustc -vV` probe outside any
 * held cargo's slot): when that cargo runs a heavy command outside a live-stack project's checkout and outside a slot
 * (`enclosingSlot`), return only once a holder (`holdForCargo`) holds a slot for its run (`heavyCargoRun`), starting
 * one when none is waiting, and saying once that it waits, and once which release-priority run it gives way to
 * (src/fleet/release-priority.ts). Any other cargo returns at once. Never fails: a build runs even when toli cannot
 * take a slot for it.
 */
export async function slotForCargo(probingCargo: number): Promise<number> {
    const cargoPid = heavyCargoRun(probingCargo);
    if (cargoPid !== null) await slotForProcess(cargoPid);
    return 0;
}

/**
 * Return only once process `pid` runs in a heavy-build slot: the slot of the check it is a heavy step of
 * (`deferredSlotRun`, src/fleet/heavy-step-slot.ts; recorded as `pid`'s `cargo-<pid>.held` naming the check's run as
 * its holder, so the rustc wrapper's crate compilations take that slot's job pool), the enclosing one
 * (`enclosingSlot`), or one a detached holder (`holdForCargo`) takes for it, started when none is waiting yet, saying
 * once that it waits and once which release-priority run it gives way to. A process below one whose holder already
 * waits in line rides that holder's slot instead of queueing a second time for its tree (T2668). Its slot's number,
 * or null when it runs without one: in a live-stack project's checkout, without flock(2), or once `pid` is gone.
 */
async function slotForProcess(pid: number): Promise<number | null> {
    if (liveStackProjectAt(process.cwd()) !== null) return null;
    const run = deferredSlotRun();
    const runSlot = run === null ? null : await slotFromRun(run);
    if (run !== null && runSlot !== null) writeTextAtomic(heldFile(pid), `${run} ${runSlot}\n`);
    const enclosing = runSlot ?? enclosingSlot();
    if (enclosing !== null) {
        await waitForLentBuilds(enclosing);
        return enclosing;
    }
    const lock = flock();
    if (lock === null) return null; // The shim's `build-slot` says so; every rustc call need not.
    mkdirSync(paths.buildSlotsDir(), { recursive: true });
    const slots = machineCapacity().buildSlots;
    const holderArgs = ["build-slot", "--hold", String(pid), "--cwd", process.cwd()];
    // An ancestor whose holder waits in line: its slot is this process's too.
    let owner = ancestry().find((anc) => anc !== process.pid && anc !== pid && claimed(anc, lock)) ?? pid;
    let told = false;
    let toldRelease: string | null = null;
    // This process's place in line, taken as it first starts a holder: the holder may start seconds later on a loaded
    // machine, and waits at this number, ahead of every build that asked after this one (T982).
    let place: number | null = null;
    while (pidAlive(owner) && !holderHolds(owner)) {
        if (!claimed(owner, lock)) {
            if (owner !== pid) {
                owner = pid; // The ancestor's holder gave up: queue for this process after all.
                continue;
            }
            place ??= placeInLine(lock);
            const holder = spawnChild(...bunCommand([TOLI_SCRIPT, ...holderArgs, "--place", String(place)]), {
                cwd: paths.root(),
                detached: true,
                stdio: "ignore",
                env: process.env,
            });
            holder.unref();
        }
        await Bun.sleep(HOLDER_POLL_MS);
        if (holderHolds(owner)) continue;
        // The holder waits silently (its output goes nowhere): say here what it waits for.
        const ahead = priorityReleaseAhead(process.cwd());
        if (ahead !== null) {
            if (ahead.id !== toldRelease) warn(priorityReleaseText(ahead));
            toldRelease = ahead.id;
        } else if (!told && busyBuildSlots() + buildsOutsideSlots(pid).length >= slots && !holderTookSlot(owner)) {
            // Read after the busy count: a slot counted busy because this holder just took it is not one it waits for.
            warn(`toli: waiting for a heavy-build slot (${slots} busy)${heldByText()}`);
            told = true;
        }
    }
    return heldCargoSlot(owner);
}
