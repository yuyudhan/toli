// T4662: a pre-push gate (`gate run`, `push --gate`) started in a clone while that project's release train (a live
// `--work release` run) works in it held the train out of its own clone for 3 h. Starting a gate there
// is now refused, naming the train; the train's own gates, its task's, and a gate in another checkout still run.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JawanRun } from "../src/jawans/runs.ts";
import { recipe, records, runs, setup } from "./gate-fixture.ts";
import type { Sandbox } from "./helpers.ts";

// Gates that do start run real detached runners.
setDefaultTimeout(90_000);

const REAL = { TOLI_DRY_RUN: "0" };

/** Record project app's release run `r-train` for task T57 working in `cwd`, in `status`, supervised by `pid`. */
function trainRun(box: Sandbox, cwd: string, status: JawanRun["status"], pid: number | null): void {
    const run: JawanRun = {
        id: "r-train",
        harness: "omp",
        task: "T57",
        project: "app",
        work: "release",
        model: null,
        cwd,
        runDir: "",
        briefPath: "",
        logPath: "",
        command: "omp",
        maxMinutes: null,
        status,
        supervisorPid: pid,
        pid,
        exitCode: null,
        signal: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        inbox: null,
        error: null,
    };
    const dir = join(box.root, "state", "jawans");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "r-train.json"), JSON.stringify(run));
}

const live: Bun.Subprocess[] = [];
/** A live process standing for the train run's supervisor. */
function supervisor(): number {
    const proc = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore" });
    live.push(proc);
    return proc.pid;
}
afterEach(() => {
    for (const proc of live.splice(0)) proc.kill();
});

describe("a gate in a clone the project's release train works in", () => {
    test("is refused by `gate run` before it starts, naming the train", () => {
        const { box, dir } = setup();
        trainRun(box, realpathSync(dir), "running", supervisor());
        const verify = recipe(box, "verify", "echo all green");
        const refused = box.toli(["gate", "run", "app", "--recipe", verify], { env: REAL });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`refusing to run the gate ${verify} in `);
        expect(refused.stderr).toContain("app's release train r-train (T57) works in this checkout");
        expect(refused.stderr).toContain("bin/toli delegate");
        expect(runs(box)).toBe(0);
        expect(records(box)).toEqual([]);
    });

    test("runs for the train itself and for the train's task", () => {
        const { box, dir } = setup();
        trainRun(box, realpathSync(dir), "running", supervisor());
        const verify = recipe(box, "verify", "echo all green");
        expect(
            box.ok(["gate", "run", "app", "--recipe", verify], { env: { ...REAL, TOLI_RUN_ID: "r-train" } }),
        ).toContain("passed");
        const again = recipe(box, "again", "echo still green");
        expect(box.ok(["gate", "run", "app", "--recipe", again], { env: { ...REAL, TOLI_TASK: "T57" } })).toContain(
            "passed",
        );
        expect(runs(box)).toBe(2);
    });

    test("runs once the train's supervisor is gone, and when the train works in another checkout", () => {
        const { box, dir } = setup();
        trainRun(box, realpathSync(dir), "running", 2 ** 22 + 1);
        const verify = recipe(box, "verify", "echo all green");
        expect(box.ok(["gate", "run", "app", "--recipe", verify], { env: REAL })).toContain("passed");
        trainRun(box, box.root, "running", supervisor());
        const again = recipe(box, "again", "echo still green");
        expect(box.ok(["gate", "run", "app", "--recipe", again], { env: REAL })).toContain("passed");
        expect(runs(box)).toBe(2);
    });
});
