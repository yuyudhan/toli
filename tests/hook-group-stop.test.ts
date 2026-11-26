// A hook stopped at its time limit, or whose runner is stopped, is stopped with its whole process group: what it
// started (a `cargo test` and its compilers, a `bin/toli build-slot` holding a heavy-build slot) never runs on orphaned,
// and the slot it held is free only once they are gone. Every process signalled here is one this test started.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunArgv } from "../src/core/bun-argv.ts";
import { runTee } from "../src/core/util.ts";
import { CANCEL_SIGNALS, type GroupResult, runGroup } from "../src/jawans/group-run.ts";
import { type StopRoot, stopTree } from "../src/jawans/stop.ts";
import { until } from "./build-slot-fixture.ts";
import { sandbox, TOLI_BIN, tempDir, withProject } from "./helpers.ts";

const WORKER = join(import.meta.dir, "..", "src", "jawans", "group-run-worker.ts");

/** The grandchild every hook here starts: a `sleep` no other process on the machine runs for this long. */
const GRANDCHILD = "sleep 37";

/** Pids of grandchildren this test started; any still running at the end is its own to stop. */
const started: number[] = [];

/** Whether `pid` runs (not a zombie) the grandchild this test started. */
function grandchildRunning(pid: number): boolean {
    const ps = Bun.spawnSync(["ps", "-o", "stat=,args=", "-p", String(pid)], { env: process.env, stdout: "pipe" });
    const [stat = "", ...args] = ps.stdout.toString().trim().split(/\s+/);
    return stat !== "" && !stat.startsWith("Z") && args.join(" ") === GRANDCHILD;
}

/** The grandchild's pid, as the hook wrote it to `file`. */
function grandchildPid(file: string): number {
    expect(existsSync(file)).toBe(true);
    const pid = Number(readFileSync(file, "utf8").trim());
    started.push(pid);
    return pid;
}

afterEach(() => {
    for (const pid of started.splice(0)) if (grandchildRunning(pid)) process.kill(pid, "SIGKILL");
});

/** A shell line starting the grandchild in the background, writing its pid to `file`, then waiting for it. */
function startsGrandchild(file: string): string {
    return `${GRANDCHILD} >/dev/null 2>&1 & echo $! > "${file}"; wait`;
}

/** Install an executable `name` hook (`body` is bash) in the clone's .git/hooks. */
function installHook(dir: string, name: string, body: string): void {
    const file = join(dir, ".git", "hooks", name);
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(file, 0o755);
}

describe("a hook past its time limit is stopped with its whole process group", () => {
    test("bin/toli commit: a pre-commit hook's background grandchild is gone once the commit is refused", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const dir = withProject(box, "app");
        box.ok(["project", "set", "app", "--hook-timeout", "1"]);
        const pidFile = join(tempDir("group"), "pid");
        installHook(dir, "pre-commit", startsGrandchild(pidFile));
        writeFileSync(join(dir, "a.txt"), "a\n");
        const refused = box.toli(["commit", "app", "-m", "Add a", "--", "a.txt"]);
        expect(refused.code).toBe(1);
        expect(grandchildRunning(grandchildPid(pidFile))).toBe(false);
        expect(refused.stderr).toContain("ran past its 1 s limit");
        expect(refused.stderr).toContain("whole process group");
    }, 30_000);

    test("bin/toli commit: a commit-msg hook's heavy-build slot is free only once the build under it is gone", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const dir = withProject(box, "app");
        box.ok(["project", "set", "app", "--hook-timeout", "5"]);
        const pidFile = join(tempDir("group"), "pid");
        const build = `${process.execPath} ${TOLI_BIN} build-slot -- sh -c '${startsGrandchild(pidFile)}'`;
        installHook(dir, "commit-msg", build);
        writeFileSync(join(dir, "a.txt"), "a\n");
        const refused = box.toli(["commit", "app", "-m", "Add a", "--", "a.txt"], { env: { TOLI_BUILD_SCOPE: "off" } });
        expect(refused.stderr).toContain("ran past its 5 s limit");
        expect(grandchildRunning(grandchildPid(pidFile))).toBe(false);
        expect(JSON.parse(box.ok(["resources", "--json"]))).toMatchObject({ buildSlotsBusy: 0 });
    }, 60_000);
});

describe("runGroup", () => {
    const shell = (file: string): string[] => ["sh", "-c", `trap '' TERM; ${startsGrandchild(file)}`];

    test("a group that ignores SIGTERM gets SIGKILL after the grace, and the run ends only once it is gone", async () => {
        const pidFile = join(tempDir("group"), "pid");
        const begun = Date.now();
        const result: GroupResult = await runGroup({
            argv: shell(pidFile),
            cwd: "/",
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            timeoutMs: 500,
            graceMs: 300,
        });
        expect(result).toMatchObject({ timedOut: true, cancelled: null, survivors: [] });
        expect(Date.now() - begun).toBeGreaterThanOrEqual(800);
        expect(grandchildRunning(grandchildPid(pidFile))).toBe(false);
    }, 30_000);

    test("a program that ends within its limit is left alone and reports its code and output", async () => {
        const result = await runGroup({
            argv: ["sh", "-c", "echo out; echo err >&2; exit 3"],
            cwd: "/",
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            timeoutMs: 10_000,
            graceMs: 300,
        });
        expect(result).toMatchObject({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false, survivors: [] });
    });

    test.each([...CANCEL_SIGNALS])(
        "%s to the worker stops the group before the worker ends",
        async (signal) => {
            const pidFile = join(tempDir("group"), "pid");
            const worker = Bun.spawn(bunArgv([WORKER]), {
                cwd: "/",
                env: process.env,
                stdin: Buffer.from(
                    JSON.stringify({ argv: shell(pidFile), cwd: "/", env: process.env, timeoutMs: null, graceMs: 300 }),
                ),
                stdout: "pipe",
                stderr: "pipe",
            });
            await until("the grandchild's pid file", () => existsSync(pidFile));
            const pid = grandchildPid(pidFile);
            worker.kill(signal);
            const result = JSON.parse(await new Response(worker.stdout).text()) as GroupResult;
            await worker.exited;
            expect(result).toMatchObject({ timedOut: false, cancelled: signal, survivors: [] });
            expect(grandchildRunning(pid)).toBe(false);
        },
        30_000,
    );
});

describe("runTee, which an exec's omp runs under", () => {
    const teeShell = (file: string): string[] => ["sh", "-c", startsGrandchild(file)];

    test("a time limit stops what onTimeout stops, and without one only the program gets SIGTERM", async () => {
        const log = join(tempDir("group"), "log");
        const bare = join(tempDir("group"), "pid");
        const alone = await runTee(teeShell(bare), log, { timeoutMs: 500 });
        expect(alone.timedOut).toBe(true);
        expect(grandchildRunning(grandchildPid(bare))).toBe(true);

        const pidFile = join(tempDir("group"), "pid");
        const stopping: Promise<number[]>[] = [];
        let root: StopRoot | null = null;
        const result = await runTee(teeShell(pidFile), log, {
            timeoutMs: 500,
            onStart: (pid) => {
                root = { pid, spawnedAtMs: Date.now() };
            },
            onTimeout: () => {
                if (root !== null) stopping.push(stopTree(root, 300));
            },
        });
        expect(result.timedOut).toBe(true);
        expect(await Promise.all(stopping)).toEqual([[]]);
        expect(grandchildRunning(grandchildPid(pidFile))).toBe(false);
    }, 30_000);
});
