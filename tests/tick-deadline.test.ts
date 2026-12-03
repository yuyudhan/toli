// T4878: a tick sat in systemd's 'activating' for hours with no child left, so the timer started no other tick.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "../src/core/util.ts";
import { type Sandbox, sandbox, withSystemd } from "./helpers.ts";

function tickBox(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    box.ok(["job", "add", "every", "--cron", "* * * * *", "--prompt", "ping"], { now: "2026-03-04T10:00:30" });
    return box;
}

describe("a hung tick", () => {
    // omp exited but a process it left behind kept its output open, so the tick waited on that output for hours with
    // no child left; no deadline or stall stop could end it, since the run's own process was already gone.
    test("a headless run whose omp exited is done even while a process it left behind holds its output open", () => {
        const box = tickBox();
        const orphan = join(box.root, "orphan-pid");
        box.stub("omp", `sleep 30 &\necho $! > "${orphan}"\necho "stub omp output"`);
        const started = Date.now();
        try {
            const said = box.ok(["job", "run", "every"]);
            expect(Date.now() - started).toBeLessThan(15_000);
            expect(said).toContain("exit 0 without job finish");
        } finally {
            const pid = Number(readFileSync(orphan, "utf8"));
            if (pidAlive(pid)) process.kill(pid, "SIGKILL");
        }
    }, 70_000);

    // A tick that never settled held the OS ticker (systemd, launchd, a cron overlap lock) until stopped by hand.
    test("a tick past its deadline exits non-zero naming the step it was stuck in, stopping the job runs it started", () => {
        const box = tickBox();
        box.ok(
            ["job", "add", "stuck", "--cron", "* * * * *", "--prompt", "Stall: 100000\nwork", "--max-minutes", "none"],
            { now: "2026-03-04T10:00:30" },
        );
        const pids = join(box.root, "omp-pids");
        box.stub("omp", `echo $$ >> "${pids}"\nexec sleep 600`);
        const started = Date.now();
        // One run-minute is 20 ms here: the tick's 180-minute deadline is 3.6 s.
        const result = box.toli(["job", "tick"], {
            now: "2026-03-04T10:05:00",
            env: { TOLI_RUN_MINUTE_MS: "20" },
            timeoutMs: 120_000,
        });
        expect(Date.now() - started).toBeLessThan(60_000);
        expect(result.code).toBe(124);
        expect(result.stderr).toContain("past its deadline of 180 min, stuck in job runs (every, stuck)");
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
            "tick: past its deadline of 180 min, stuck in job runs (every, stuck); its job runs stopped, exiting",
        );
        for (const pid of readFileSync(pids, "utf8").trim().split("\n")) expect(pidAlive(Number(pid))).toBe(false);
    }, 130_000);

    // With TimeoutStartSec=infinity a hung tick sat in 'activating' for hours and the timer started no other.
    test("schedule install bounds the systemd tick unit's start past the tick's own deadline", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        box.ok(["schedule", "install"], { env: systemd.env });
        const service = readFileSync(join(systemd.units, "toli-tick.service"), "utf8");
        expect(service).toMatch(/^TimeoutStartSec=185min$/m);
    });
});
