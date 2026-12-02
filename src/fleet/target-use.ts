// Who uses a cargo target right now, for the disk keeper's wipes (src/fleet/cargo-lock.ts): the process table with
// what each process runs and where, the build tools among them, and the cargo processes in a target's workspace.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pidAlive, platform, run } from "../core/util.ts";
import { busySlots } from "./build-queue.ts";
import { buildTool, configuredBuildTools, harnessHelper } from "./build-tools.ts";
import { containerMounts, type ProcMount, procCargoCwds, procLink } from "./disk-proc.ts";
import { allOpenFiles, type HeldFile, real, within } from "./disk-scan.ts";
import { type LiveBuild, liveBuilds } from "./live-builds.ts";
import { procFile } from "./resources.ts";

/**
 * One other process: its parent's pid, its command line, the executable and mapped files it runs, and its working
 * directory. `uninspected`: one of this user's processes whose files could not be read (lsof left it out while it was
 * exec'ing, or the process is not dumpable); the keeper counts it as using a target only when its command line could
 * run from it. `mounts`: for one in a container, the folders it sees mapped to this host's paths (disk-proc.ts
 * containerMounts).
 */
export type ProcessUse = {
    pid: string;
    ppid?: string;
    args: string;
    files: string[];
    cwd: string | null;
    uninspected?: true;
    mounts?: ProcMount[];
};

/** A held heavy-build slot: its holder's pid and where the holder said it builds (build-queue.ts). */
export type SlotPlace = { pid: string; cwd: string };

/** Every held heavy-build slot's holder and where it builds. */
function slotPlaces(): SlotPlace[] {
    return busySlots().map((slot) => ({ pid: String(slot.pid), cwd: slot.cwd }));
}

/**
 * Rechecks of one of this user's processes lsof left out, `RECHECK_MS` apart (about 2 s in all), before it counts as
 * uninspected: a process caught mid-exec on a loaded machine becomes readable once its exec completes.
 */
const RECHECKS = 40;
const RECHECK_MS = 50;

/** Parse lsof `-Fpfn` output into the table's entries; returns the pids it reported. */
function readLsof(stdout: string, table: Map<string, ProcessUse>): Set<string> {
    const seen = new Set<string>();
    let current: ProcessUse | undefined;
    let fd = "";
    for (const line of stdout.split("\n")) {
        const value = line.slice(1);
        if (line.startsWith("p")) {
            current = table.get(value);
            seen.add(value);
        } else if (line.startsWith("f")) fd = value;
        else if (line.startsWith("n") && current !== undefined) {
            if (fd === "cwd") current.cwd = value;
            else current.files.push(value);
        }
    }
    return seen;
}

/**
 * Every process but this one (`ps`), with what it runs and where; null when the table cannot be read. A process of
 * this user that cannot be inspected is kept as `uninspected`, never as one that uses nothing: lsof silently leaves out
 * a process caught mid-exec (a test binary cargo just started), and under load that is common.
 */
function processTable(): ProcessUse[] | null {
    const listed = run(["ps", "-axww", "-o", "pid=,ppid=,uid=,stat=,args="], { timeoutMs: 30_000 });
    if (listed.code !== 0) return null;
    const me = String(process.pid);
    const uid = String(process.getuid?.() ?? -1);
    const table = new Map<string, ProcessUse>();
    const mine: string[] = [];
    for (const line of listed.stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        const pid = match?.[1];
        if (pid === undefined || pid === me) continue;
        table.set(pid, { pid, ppid: match?.[2] ?? "", args: match?.[5] ?? "", files: [], cwd: null });
        // Zombies hold no files; other users' processes are not ours to read.
        if (match?.[3] === uid && !(match?.[4] ?? "").startsWith("Z")) mine.push(pid);
    }
    if (platform() === "linux") {
        for (const entry of table.values()) {
            const exe = procLink(entry.pid, "exe");
            if (exe !== null) entry.files.push(exe);
            entry.cwd = procLink(entry.pid, "cwd");
        }
        for (const pid of mine) {
            const entry = table.get(pid);
            if (entry === undefined || entry.files.length > 0 || !existsSync(procFile(pid))) continue;
            entry.uninspected = true;
            const mounts = containerMounts(pid);
            if (mounts !== null) entry.mounts = mounts;
        }
        return [...table.values()];
    }
    // macOS: the executable and every mapped file (`txt`) plus the working directory of each process, in one pass.
    const files = run(["lsof", "-a", "-d", "cwd,txt", "-w", "-Fpfn"], { timeoutMs: 60_000 });
    if (files.stdout === "" && files.code !== 0) return null;
    const seen = readLsof(files.stdout, table);
    for (const pid of mine) {
        if (seen.has(pid)) continue;
        const entry = table.get(pid);
        if (entry === undefined) continue;
        let inspected = false;
        for (let attempt = 0; attempt < RECHECKS && !inspected; attempt++) {
            if (attempt > 0) Bun.sleepSync(RECHECK_MS);
            const one = run(["lsof", "-a", "-p", pid, "-d", "cwd,txt", "-w", "-Fpfn"], { timeoutMs: 10_000 });
            inspected = readLsof(one.stdout, table).has(pid) || !pidAlive(Number(pid));
        }
        if (inspected) continue;
        entry.uninspected = true;
        // lsof still cannot read it, but ps shows what it exec'd: its program path tells which target it runs from.
        const args = run(["ps", "-o", "args=", "-p", pid], { timeoutMs: 10_000 }).stdout.trim();
        if (args !== "") entry.args = args;
        const program = args.split(/\s+/)[0] ?? "";
        if (program.startsWith("/")) entry.files.push(real(program));
    }
    return [...table.values()];
}

/** `path` as this host names it, for a process that sees `mounts`; null when no mount shows it. */
function onHost(path: string, mounts: ProcMount[]): string | null {
    let best: ProcMount | undefined;
    for (const mount of mounts) {
        if (within(path, mount.at) && (best === undefined || mount.at.length > best.at.length)) best = mount;
    }
    return best === undefined ? null : join(best.host, relative(best.at, path));
}

/**
 * Whether a relative `program` started anywhere from `top` down to the target `dir` is a file in `dir`: its working
 * directory cannot be seen, so the target is one it may run from only when the program is really there.
 */
function relativeFrom(program: string, dir: string, top: string): boolean {
    for (let folder = dirname(dir); within(folder, top); folder = dirname(folder)) {
        const path = resolve(folder, program);
        if (within(path, dir) && path !== dir && existsSync(path)) return true;
        if (folder === dirname(folder)) break;
    }
    return false;
}

/**
 * Whether a process that could not be inspected may run from a target: its command line names the target or its
 * workspace, or its program is a file in the target. A relative program (its working directory unseen) counts when
 * it names a file in the target from one of the target's parent folders. For a process in a container, the program
 * is looked up through its mounts, and a target no mount shows is not one it can run from. Any other process, such as
 * a service manager that is not dumpable or another project's dev server, says nothing about the target; a build tool
 * among them is placed by targetUse through where it was started (placeUnseen).
 */
function mayRunFrom(entry: ProcessUse, dir: string, places: string[]): boolean {
    if (places.some((place) => entry.args.includes(place))) return true;
    const program = entry.args.trim().split(/\s+/)[0] ?? "";
    if (!program.includes(sep)) return false;
    const mounts = entry.mounts;
    if (mounts === undefined) return !program.startsWith(sep) && relativeFrom(program, dir, sep);
    if (program.startsWith(sep)) {
        const path = onHost(program, mounts);
        return path !== null && within(path, dir);
    }
    return mounts.some((mount) => within(dir, mount.host) && relativeFrom(program, dir, mount.host));
}

/** The folder a `--cwd <dir>` or `--cwd=<dir>` argument names (omp's, a harness's), or null when there is none. */
function cwdArg(args: string): string | null {
    const words = args.trim().split(/\s+/);
    for (const [at, word] of words.entries()) {
        if (word === "--cwd") return words[at + 1] ?? null;
        if (word.startsWith("--cwd=")) return word.slice("--cwd=".length);
    }
    return null;
}

/**
 * Where a process whose working directory cannot be read was started: its own `--cwd` argument (a relative one taken
 * from where its parent runs), else where its parent runs, up its ancestors to the nearest one whose working directory
 * can be read; null when no ancestor tells. Linux hides the working directory of a process whose group differs from
 * the reader's, though `ps` still shows its command line and parent.
 */
function startedIn(entry: ProcessUse, byPid: Map<string, ProcessUse>, seen: Set<string>): string | null {
    if (entry.cwd !== null) return entry.cwd;
    if (seen.has(entry.pid)) return null;
    seen.add(entry.pid);
    const parent = entry.ppid === undefined ? undefined : byPid.get(entry.ppid);
    const named = cwdArg(entry.args);
    if (named !== null && isAbsolute(named)) return named;
    const base = parent === undefined ? null : startedIn(parent, byPid, seen);
    if (named === null || base === null) return base;
    return resolve(base, named);
}

/**
 * Where an unseeable build tool runs, as far as can be told: where it or its ancestors were started (startedIn), else
 * the folder a heavy-build slot held by it or one of its ancestors builds in; null when neither names a folder other
 * than `/` or the home folder, which say nothing about which target it builds.
 */
function placeUnseen(entry: ProcessUse, table: ProcessUse[], slots: SlotPlace[], roots: Set<string>): string | null {
    const byPid = new Map(table.map((process) => [process.pid, process]));
    const started = startedIn(entry, byPid, new Set());
    if (started !== null && !roots.has(real(started))) return real(started);
    const lineage = new Set<string>();
    for (let pid: string | undefined = entry.pid; pid !== undefined && !lineage.has(pid); pid = byPid.get(pid)?.ppid)
        lineage.add(pid);
    const slot = slots.find((held) => lineage.has(held.pid) && !roots.has(real(held.cwd)));
    return slot === undefined ? null : real(slot.cwd);
}

/**
 * Why a process uses `target` right now, or null when none does: one runs an executable or maps a file under it (a
 * test binary cargo started after releasing its locks), works inside the workspace that owns it (the folder holding
 * `target/`; never a harness's idle helper, harnessHelper), or is a build tool running in, above or on that workspace.
 * A build tool whose working directory cannot be read is placed where it or its ancestors were started, or where a
 * slot it holds builds (placeUnseen), and uses the target when that folder is in, above or on the workspace, or its
 * command line could run from the target (mayRunFrom); one that cannot be placed at all uses every target. An
 * unreadable process table is a reason too, and so is a process that could not be inspected whose command line could
 * run from the target (mayRunFrom).
 */
export function targetUse(
    target: string,
    processes: () => ProcessUse[] | null = processTable,
    buildTools: () => string[] = configuredBuildTools,
    slots: () => SlotPlace[] = slotPlaces,
): string | null {
    const dir = real(target);
    const workspaces = [...new Set([dirname(dir), dirname(target)])];
    const places = [...new Set([dir, target, ...workspaces])];
    const table = processes();
    if (table === null) return "cannot read the process table to see who uses it";
    const extra = buildTools();
    const roots = new Set(["/", real(homedir())]);
    let held: SlotPlace[] | undefined;
    for (const entry of table) {
        const file = entry.files.find((path) => within(path, dir));
        if (file !== undefined) return `process ${entry.pid} runs ${file}`;
        const cwd = entry.cwd;
        if (cwd !== null && !harnessHelper(entry.args) && workspaces.some((workspace) => within(cwd, workspace)))
            return `process ${entry.pid} runs in ${cwd}`;
        const tool = buildTool(entry.args, extra);
        if (tool === null) continue;
        if (cwd === null) {
            held ??= slots();
            const place = placeUnseen(entry, table, held, roots);
            if (place === null) return `${tool} (pid ${entry.pid}) runs where it cannot be seen`;
            const related = workspaces.some((workspace) => within(place, workspace) || within(workspace, place));
            if (related || mayRunFrom(entry, dir, places))
                return `${tool} (pid ${entry.pid}) runs where it cannot be seen, started in ${place}`;
            continue;
        }
        const above = !roots.has(cwd) && workspaces.some((workspace) => within(workspace, cwd));
        if (above || workspaces.some((workspace) => entry.args.includes(workspace)))
            return `${tool} (pid ${entry.pid}) builds in ${workspaces[0]}`;
    }
    // Only when nothing seen uses it: a process that could not be inspected might be running from it.
    const unseen = table.find((entry) => entry.uninspected === true && mayRunFrom(entry, dir, places));
    return unseen === undefined ? null : `process ${unseen.pid} could not be inspected and may run from it`;
}

/** The working directory of every cargo process (`cargo`, `cargo-clippy`, `cargo-nextest`, ...; `lsof -c cargo`). */
function cargoCwds(): { pid: string; cwd: string }[] {
    if (platform() === "linux") return procCargoCwds();
    const listed = run(["lsof", "-a", "-d", "cwd", "-c", "cargo", "-w", "-Fpn"], { timeoutMs: 60_000 });
    const cwds: { pid: string; cwd: string }[] = [];
    let pid = "";
    for (const line of listed.stdout.split("\n")) {
        if (line.startsWith("p")) pid = line.slice(1);
        else if (line.startsWith("n")) cwds.push({ pid, cwd: line.slice(1) });
    }
    return cwds;
}

/**
 * A cargo process whose working directory lies in `workspace`, as `cargo (pid N) runs in <dir>`, or null. `cargo test`
 * drops its build lock once compiling is done and then runs the test binaries one by one; between two of them nothing
 * in the target is open, yet cargo is about to start the next.
 */
export function cargoRunsIn(
    workspace: string,
    cargos: () => { pid: string; cwd: string }[] = cargoCwds,
): string | null {
    const found = cargos().find((cargo) => within(cargo.cwd, workspace));
    return found === undefined ? null : `cargo (pid ${found.pid}) runs in ${found.cwd}`;
}

/** What a target wipe asks the machine about who uses the target; the live machine unless a caller injects its own. */
export type UseProbes = {
    /** Every process but this one with what it runs and where; null when the table cannot be read. */
    processes: () => ProcessUse[] | null;
    /** Every file a process other than this one holds open, runs or maps. */
    openFiles: () => HeldFile[];
    /** The working directory of every cargo process. */
    cargos: () => { pid: string; cwd: string }[];
    /** The machine's own build tools (capacity.diskBuildTools), beside the generic ones. */
    buildTools: () => string[];
    /** The running builds: cargo and rustc processes and held heavy-build slots (live-builds.ts). */
    builds: () => LiveBuild[];
    /** Every held heavy-build slot's holder and where it builds, to place a build tool whose cwd is unseen. */
    slots: () => SlotPlace[];
};

export const LIVE_PROBES: UseProbes = {
    processes: processTable,
    openFiles: allOpenFiles,
    cargos: cargoCwds,
    buildTools: configuredBuildTools,
    builds: liveBuilds,
    slots: slotPlaces,
};
