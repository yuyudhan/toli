// Cargo-like build output and sandboxes for the disk keeper's tests (tests/disk*.test.ts).
import { dlopen, FFIType } from "bun:ffi";
import { expect, test } from "bun:test";
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import { type Sandbox, sandbox, tempDir, withProject } from "./helpers.ts";

/**
 * A keeper test: each builds origin repos and clones with git and runs bin/toli several times. That real I/O takes
 * 2-8 s on an idle machine but has taken 67 s at load average 30-60, so each allows 120 s.
 */
export function keeperTest(name: string, run: () => void): void {
    test(name, run, 120_000);
}

/**
 * A sandbox whose `ps` and `lsof` report no other processes and no open files, so the keeper sees only what a test
 * sets up (running jawans in state/, cargo's locks) and never the host's own processes.
 */
export function keeperBox(): Sandbox {
    const box = sandbox();
    box.stub("ps", "exit 0");
    box.stub("lsof", "exit 0");
    return box;
}

/** Merge `capacity` into the sandbox's config/machine.json. */
export function setCapacity(box: Sandbox, capacity: Record<string, number | boolean>): void {
    const file = join(box.root, "config", "machine.json");
    const machine = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...machine, capacity }));
}

/** A `df -Pk` stub line for a volume of `totalGB` with `$kb` (a shell variable the script sets) available. */
export function dfLine(totalGB: number): string {
    const total = totalGB * 1024 * 1024;
    return `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x ${total} 1 %s 50%% /\\n' "$kb"`;
}

/** A clone with a cargo-style target, node_modules and dist, all git-ignored, plus a tracked dist in `docs/`. */
export function buildOutput(box: Sandbox, clone: string): void {
    writeFileSync(join(clone, ".gitignore"), "target/\nnode_modules/\ndist/\n");
    mkdirSync(join(clone, "docs", "dist"), { recursive: true });
    writeFileSync(join(clone, "docs", "dist", "page.html"), "tracked\n");
    box.git(clone, ["add", "-f", ".gitignore", "docs/dist/page.html"]);
    box.git(clone, ["commit", "-m", "tracked dist"]);
    mkdirSync(join(clone, "target", "debug", "deps"), { recursive: true });
    writeFileSync(join(clone, "target", "debug", ".cargo-lock"), "");
    writeFileSync(join(clone, "target", "debug", "deps", "libx.rlib"), "x".repeat(4096));
    mkdirSync(join(clone, "web", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(clone, "web", "node_modules", "pkg", "index.js"), "1\n");
    mkdirSync(join(clone, "web", "dist"), { recursive: true });
    writeFileSync(join(clone, "web", "dist", "app.js"), "1\n");
}

/** A sandbox with registered projects, each clone holding cargo-like build output; returns the resolved clones. */
export function clones(box: Sandbox, names: string[]): string[] {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    box.stub("docker", "exit 1");
    box.stub("sccache", "exit 2");
    return names.map((name) => {
        const clone = realpathSync(withProject(box, name));
        buildOutput(box, clone);
        return clone;
    });
}

/** Age a clone's build output folders and their direct children, which is what the keeper's "last used" reads. */
export function ageOutput(clone: string, minutes: number): void {
    for (const dir of ["target", "web/node_modules", "web/dist"]) {
        for (const path of [join(clone, dir, "debug"), join(clone, dir, "pkg"), join(clone, dir, "app.js")])
            if (existsSync(path)) age(path, minutes);
        age(join(clone, dir), minutes);
    }
}

/** `bin/toli disk keep <args> --json` in `box`, no dry run, with `env` added; returns its report. */
export function keep(box: Sandbox, args: string[], env: Record<string, string> = {}): KeepReport {
    const options = { env: { TOLI_DRY_RUN: "0", ...env } };
    return JSON.parse(box.ok(["disk", "keep", ...args, "--json"], options)) as KeepReport;
}

/** A running jawan run of `project` working in `cwd`, its supervisor this (live) test process. */
export function runningJawan(box: Sandbox, project: string, cwd: string): void {
    const dir = join(box.root, "state", "jawans");
    mkdirSync(dir, { recursive: true });
    const id = "j-20261105-000000-test";
    writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
            id,
            harness: "omp",
            task: "T1",
            project,
            work: "ship",
            model: null,
            cwd,
            runDir: dir,
            briefPath: join(dir, "brief.md"),
            logPath: join(dir, "log"),
            command: "omp",
            maxMinutes: 60,
            status: "running",
            supervisorPid: process.pid,
            pid: process.pid,
            exitCode: null,
            signal: null,
            startedAt: "2026-11-05T00:00:00.000Z",
            endedAt: null,
            inbox: null,
            error: null,
        }),
    );
}

/** Record T1, a live native jawan's release train, with `clone` (a main clone) as its workspace. */
export function releaseTrain(box: Sandbox, clone: string): void {
    box.ok(["task", "add", "alpha", "Release train"]);
    const backlogFile = join(box.root, "data", "backlog.json");
    const backlog = JSON.parse(readFileSync(backlogFile, "utf8")) as { tasks: Record<string, unknown>[] };
    Object.assign(backlog.tasks[0] ?? {}, {
        status: "active",
        agent: "AlphaTrain",
        agentSession: { agent: "AlphaTrain", pid: process.pid },
        dispatchedAt: new Date().toISOString(),
        workspace: { strategy: "same-branch", path: clone, branch: "main", base: "main" },
    });
    writeFileSync(backlogFile, JSON.stringify(backlog));
}

/**
 * The environment of a keeper run on a Linux machine whose root is mounted with `options` (`rw`: atime on every read;
 * `rw,relatime`: at most once a day) and on which no process runs: a fake /proc holding only `self/mounts`.
 */
export function linuxMount(options: string): Record<string, string> {
    const proc = tempDir("proc");
    mkdirSync(join(proc, "self"));
    writeFileSync(join(proc, "self", "mounts"), `/dev/x / ext4 ${options} 0 0\n`);
    return { TOLI_PLATFORM: "linux", TOLI_PROC_DIR: proc };
}

export const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

/** Hold an exclusive flock on `file` as a compiling cargo would; returns the release. */
export function holdLock(file: string): () => void {
    const fd = openSync(file, "r");
    expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
    return () => {
        libc.symbols.flock(fd, 8);
        closeSync(fd);
    };
}

/** Set a file's or folder's atime and mtime to `minutes` ago. */
export function age(path: string, minutes: number): void {
    const when = new Date(Date.now() - minutes * 60_000);
    utimesSync(path, when, when);
}

/** Write `path` (and its folders) holding `bytes` bytes. */
export function artifact(path: string, bytes = 4096): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x".repeat(bytes));
    return path;
}

/**
 * A cargo profile dir `<target>/debug` whose artifacts in deps, build, .fingerprint and incremental were last used
 * `staleMinutes` ago, beside fresh ones just written, its `.cargo-lock` as old as the stale ones.
 */
export function agedTarget(target: string, staleMinutes: number): { lock: string; stale: string[]; fresh: string[] } {
    const debug = join(target, "debug");
    const lock = artifact(join(debug, ".cargo-lock"), 0);
    const staleFiles = [
        artifact(join(debug, "deps", "libold-1a2b.rlib")),
        artifact(join(debug, ".fingerprint", "old-1a2b", "lib-old")),
        artifact(join(debug, "build", "old-3c4d", "out", "generated.rs")),
        artifact(join(debug, "incremental", "old-5e6f", "s-abc-working", "query-cache.bin")),
    ];
    const fresh = [
        artifact(join(debug, "deps", "libnew-7a8b.rlib")),
        artifact(join(debug, ".fingerprint", "new-7a8b", "lib-new")),
    ];
    const stale = [
        join(debug, "deps", "libold-1a2b.rlib"),
        join(debug, ".fingerprint", "old-1a2b"),
        join(debug, "build", "old-3c4d"),
        join(debug, "incremental", "old-5e6f"),
    ];
    // Files first, then their folders deepest first: writing a file moves its folder's mtime.
    for (const file of [...staleFiles, lock]) age(file, staleMinutes);
    const folders = [
        join(debug, "build", "old-3c4d", "out"),
        join(debug, "incremental", "old-5e6f", "s-abc-working"),
        ...stale.slice(1),
        join(debug, ".fingerprint", "new-7a8b"),
    ];
    for (const folder of folders) age(folder, staleMinutes);
    return { lock, stale, fresh };
}
