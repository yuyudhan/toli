// A job of a heavy-build slot's job pool (state/build-slots/jobs-<slot>/<k>, bin/shims/toli-rustc-wrapper) that names
// no owner never blocks the pool for good (T1049: on a full disk the wrapper's noclobber create of a job succeeded and
// its pid write failed, so the job stayed an empty file; the dead-owner check skipped it as ownerless, and the pool's
// six such jobs held a build for 40 minutes until removed by hand). A wrapper whose owner write fails removes its job
// before it goes on, and a job that has named no owner for the wrapper's grace is taken over. Whoever takes a slot
// also frees its pool's jobs nobody holds (T4021: wrappers killed between the create and the write had left 3 of a
// slot's 4 jobs empty, so a gate compiled one crate at a time for hours).
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { shareJobs, UNOWNED_JOB_GRACE_MS } from "../src/fleet/job-pool.ts";
import { inProcess, tempDir } from "./helpers.ts";

const RUSTC_WRAPPER = resolve(import.meta.dir, "..", "bin", "shims", "toli-rustc-wrapper");
// The wrapper is a shell script whose grace is counted in its own real sleeps, so these runs take real time; each is
// killed by a watchdog in case the wrapper waits forever, which is the failure these tests look for.
/** Long past the wrapper's grace for a job without an owner (2 s), short of forever. */
const WAIT_MS = 15_000;
/** How long a wrapper that should wait is watched: twice that grace. */
const PAST_GRACE_MS = 4_000;

/** A toli root whose slot 1 has a job pool of `size` jobs, and a rustc that prints the job it compiles in. */
function pool(size: number): { root: string; jobs: string; rustc: string } {
    const root = tempDir("job-owner");
    const jobs = join(root, "state", "build-slots", "jobs-1");
    mkdirSync(jobs, { recursive: true });
    writeFileSync(join(jobs, "size"), `${size}\n`);
    const rustc = join(root, "rustc");
    writeFileSync(rustc, '#!/bin/sh\necho "job=${TOLI_BUILD_JOB:-none}"\n');
    chmodSync(rustc, 0o755);
    return { root, jobs, rustc };
}

/**
 * One crate compilation through the wrapper in slot 1, run by `/bin/sh -c <prelude>; exec <wrapper> ...`; killed after
 * `waitMs` (`timedOut`).
 */
async function compile(
    root: string,
    rustc: string,
    prelude = ":",
    waitMs = WAIT_MS,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
    const proc = Bun.spawn(
        ["/bin/sh", "-c", `${prelude}; exec "$0" "$@"`, RUSTC_WRAPPER, rustc, "--crate-name", "demo"],
        {
            env: {
                PATH: "/usr/bin:/bin",
                TOLI_ROOT: root,
                TOLI_BUILD_SLOT: "1",
                TOLI_BUILD_JOB: "",
                TOLI_RUSTC_WRAPPER_NEXT: "",
            },
            stdout: "pipe",
            stderr: "pipe",
        },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
    }, waitMs);
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    clearTimeout(timer);
    return { code, stdout, stderr, timedOut };
}

describe("a job that names no owner never blocks its slot's job pool (T1049)", () => {
    test(
        "a job left empty takes no compilation forever: it is taken over once past its grace",
        async () => {
            const { root, jobs, rustc } = pool(1);
            writeFileSync(join(jobs, "1"), "");
            const result = await compile(root, rustc);
            expect(result.timedOut).toBe(false);
            expect(result.code).toBe(0);
            expect(result.stdout).toBe(`job=${join(jobs, "1")}\n`);
            expect(existsSync(join(jobs, "1"))).toBe(false);
        },
        WAIT_MS + 5_000,
    );

    test(
        "a job holding no pid takes no compilation forever either",
        async () => {
            const { root, jobs, rustc } = pool(1);
            writeFileSync(join(jobs, "1"), "not a pid\n");
            const result = await compile(root, rustc);
            expect(result.timedOut).toBe(false);
            expect(result.stdout).toBe(`job=${join(jobs, "1")}\n`);
        },
        WAIT_MS + 5_000,
    );

    test(
        "a job whose owner write fails is removed, and the crate compiles without one",
        async () => {
            const { root, jobs, rustc } = pool(1);
            // A file size limit of 0 fails every write past the create, as a full disk does (EFBIG, not SIGXFSZ).
            const result = await compile(root, rustc, "trap '' XFSZ; ulimit -f 0");
            expect(result.timedOut).toBe(false);
            expect(result.code).toBe(0);
            expect(result.stdout).toBe("job=none\n");
            expect(result.stderr).toContain("could not write");
            expect(readdirSync(jobs)).toEqual(["size"]);
        },
        WAIT_MS + 5_000,
    );

    test(
        "a job a live wrapper holds is never taken over",
        async () => {
            const { root, jobs, rustc } = pool(1);
            writeFileSync(join(jobs, "1"), `${process.pid}\n`);
            const result = await compile(root, rustc, ":", PAST_GRACE_MS);
            expect(result.timedOut).toBe(true);
            expect(result.stdout).toBe("");
        },
        PAST_GRACE_MS + 5_000,
    );

    test(
        "a job just created and not yet written is left to its writer inside the grace",
        async () => {
            const { root, jobs, rustc } = pool(1);
            writeFileSync(join(jobs, "1"), "");
            // Half the wrapper's 2 s grace: the writer of a job may be that slow between its create and its pid write.
            const result = await compile(root, rustc, ":", 1_000);
            expect(result.timedOut).toBe(true);
            expect(result.stdout).toBe("");
            expect(readFileSync(join(jobs, "1"), "utf8")).toBe("");
        },
        PAST_GRACE_MS + 5_000,
    );
});

describe("a slot taken frees the jobs nobody holds in its pool (T4021)", () => {
    /** A pid that was alive and is no longer. */
    async function deadPid(): Promise<number> {
        const proc = Bun.spawn(["/bin/sh", "-c", "exit 0"]);
        await proc.exited;
        return proc.pid;
    }

    test("empty, unparsable and dead-pid jobs past the grace go; live and fresh ones stay", async () => {
        const { root, jobs } = pool(6);
        const aged = new Date(Date.now() - UNOWNED_JOB_GRACE_MS - 60_000);
        writeFileSync(join(jobs, "1"), ""); // Killed between create and write, days ago.
        writeFileSync(join(jobs, "2"), "garbage\n");
        writeFileSync(join(jobs, "3"), `${await deadPid()}\n`);
        writeFileSync(join(jobs, "4"), `${process.pid}\n`);
        for (const k of ["1", "2", "3", "4"]) utimesSync(join(jobs, k), aged, aged);
        writeFileSync(join(jobs, "5"), ""); // A writer between its create and its write right now.
        inProcess(root, () => shareJobs(1, 6));
        expect(readdirSync(jobs).sort()).toEqual(["4", "5", "size"]);
        expect(readFileSync(join(jobs, "size"), "utf8")).toBe("6\n");
    });
});
