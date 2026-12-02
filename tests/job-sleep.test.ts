// A coordinator slept 1 h 45 m with jobs mid-run and 26 of 112 runs timed out (T4663): headless runs hold a macOS
// sleep assertion, and a timed-out run gets one retry.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

function tickBox(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    box.ok(["job", "add", "every", "--cron", "* * * * *", "--prompt", "ping"], { now: "2026-03-04T10:00:30" });
    return box;
}

const due = (box: Sandbox, now: string): string[] =>
    (JSON.parse(box.ok(["job", "due", "--json"], { now })) as { name: string }[]).map((job) => job.name);

describe("job runs and sleep", () => {
    test("a timed-out run is due again at once, once: a retry that times out too waits for the schedule", () => {
        const box = tickBox();
        box.ok(["job", "add", "slow", "--cron", "0 0 1 1 *", "--prompt", "work", "--max-minutes", "1"]);
        box.stub("omp", "exec sleep 60");
        const env = { TOLI_RUN_MINUTE_MS: "500" };
        box.ok(["job", "run", "slow"], { env });
        expect(due(box, "2026-03-04T10:00:40")).toContain("slow");
        expect(
            box
                .ok(["job", "list"])
                .split("\n")
                .find((line) => line.startsWith("slow\t")),
        ).toContain("next=now (retry of a timed-out run)");
        box.ok(["job", "run", "slow"], { env });
        expect(due(box, "2026-03-04T10:00:50")).not.toContain("slow");
        const results = JSON.parse(box.ok(["job", "results", "--json"])) as { status: string; path: string }[];
        expect(results.map((result) => result.status)).toEqual(["timed-out", "timed-out"]);
        const retried = results.filter((result) => readFileSync(result.path, "utf8").includes("- retry: yes"));
        expect(retried.length).toBe(1);
    });

    test("on macOS a headless run holds a caffeinate sleep assertion while omp runs, released after; never on Linux", () => {
        const box = tickBox();
        const args = join(box.root, "caffeinate-args");
        const pidFile = join(box.root, "caffeinate-pid");
        const seen = join(box.root, "seen-by-omp");
        box.stub("caffeinate", `echo "$$" > "${pidFile}"\necho "$@" > "${args}"\nexec sleep 60`);
        box.stub(
            "omp",
            `i=0; while [ ! -s "${args}" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\ncat "${args}" > "${seen}"`,
        );
        box.ok(["job", "run", "every"], { env: { TOLI_PLATFORM: "darwin" } });
        expect(readFileSync(seen, "utf8").trim()).toMatch(/^-i -s -w \d+$/);
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        let alive = true;
        for (let i = 0; i < 50 && alive; i++) {
            try {
                process.kill(pid, 0);
                Bun.sleepSync(100);
            } catch {
                alive = false;
            }
        }
        expect(alive).toBe(false);
        rmSync(args);
        box.stub("omp", "true");
        box.ok(["job", "run", "every"], { env: { TOLI_PLATFORM: "linux" } });
        expect(existsSync(args)).toBe(false);
    });
});
