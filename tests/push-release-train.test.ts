// T2232: a nightly `bin/toli push` in the clone a release train was using ran the project's full pre-push check and
// held the train up for hours. A push refuses a checkout on a `release/*` branch, or one a live jawan holds (the
// catch-up's own check, src/projects/catch-up-hold.ts checkoutHolder); the train itself pushes with `--release-train`.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdRecord, livePid } from "./catch-up-fixture.ts";
import { type Sandbox, sandbox, TOLI_BIN, withProject } from "./helpers.ts";

const TRAIN = "j-20261122-080000-cccc";

/** A live (`running`, supervised by this test process) jawan run record working in `cwd`. */
function liveRun(box: Sandbox, id: string, fields: Record<string, unknown>): void {
    const dir = join(box.root, "state", "jawans");
    const runDir = join(dir, id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "brief.md"), "TOLI_BRIEF v1\n");
    writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
            id,
            harness: "omp",
            task: null,
            project: "alpha",
            work: "release",
            model: null,
            cwd: box.root,
            runDir,
            briefPath: join(runDir, "brief.md"),
            logPath: join(runDir, "output.log"),
            command: "omp",
            maxMinutes: null,
            status: "running",
            supervisorPid: process.pid,
            pid: process.pid,
            exitCode: null,
            signal: null,
            startedAt: "2026-11-22T08:00:00.000Z",
            endedAt: null,
            inbox: null,
            error: null,
            ...fields,
        }),
    );
}

/** Machine m1 with project alpha (standing push grant), its clone on `branch` one commit past main. */
function machine(branch: string): { box: Sandbox; clone: string; origin: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = withProject(box, "alpha");
    box.ok(["project", "set", "alpha", "--standing-push", "yes"]);
    box.git(clone, ["switch", "--quiet", "-c", branch]);
    writeFileSync(join(clone, "work.txt"), "work\n");
    box.git(clone, ["add", "work.txt"]);
    box.git(clone, ["commit", "--quiet", "-m", "work"]);
    return { box, clone, origin: join(box.root, ".origin", "alpha.git") };
}

const onOrigin = (box: Sandbox, origin: string, branch: string): string =>
    box.git(origin, ["branch", "--list", branch]);

describe("push guards for release trains", () => {
    test("a checkout on a release/* branch is refused; the train pushes it with --release-train", () => {
        const { box, origin } = machine("release/v1.0.0");
        const refused = box.toli(["push", "alpha"]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(
            "refusing to push alpha: projects/alpha is on release/v1.0.0, a release train's branch; " +
                "only the train pushes it (--release-train)",
        );
        expect(onOrigin(box, origin, "release/v1.0.0")).toBe("");

        expect(box.ok(["push", "alpha", "--release-train"])).toContain("push log:");
        expect(onOrigin(box, origin, "release/v1.0.0")).not.toBe("");
    });

    test("a checkout a live jawan run holds is refused until it ends; --release-train pushes meanwhile", () => {
        const { box, clone, origin } = machine("nightly");
        liveRun(box, TRAIN, { cwd: clone });
        const refused = box.toli(["push", "alpha"]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(
            `refusing to push alpha: projects/alpha is held (jawan run ${TRAIN} works in it); its pre-push check ` +
                "would run beside that work. Push once it ends, or --release-train from the train itself",
        );
        expect(onOrigin(box, origin, "nightly")).toBe("");

        // The train's own run (TOLI_RUN_ID) is never its own holder.
        expect(box.ok(["push", "alpha"], { env: { TOLI_RUN_ID: TRAIN } })).toContain("push log:");

        liveRun(box, TRAIN, { cwd: clone, status: "done" });
        writeFileSync(join(clone, "more.txt"), "more\n");
        box.git(clone, ["add", "more.txt"]);
        box.git(clone, ["commit", "--quiet", "-m", "more"]);
        expect(box.ok(["push", "alpha"])).toContain("push log:");
    });

    // T2313: a queued catch-up run blocked tested pushes on the fleet until it was cancelled; it works nowhere yet.
    test("a queued run in the clone holds nothing; once it starts it holds the clone", () => {
        const { box, clone, origin } = machine("nightly");
        liveRun(box, TRAIN, { cwd: clone, status: "queued", supervisorPid: null, pid: null, catchUp: "v1.0.0" });
        expect(box.ok(["push", "alpha"])).toContain("push log:");
        expect(onOrigin(box, origin, "nightly")).toContain("nightly");

        liveRun(box, TRAIN, { cwd: clone, status: "starting", pid: null, catchUp: "v1.0.0" });
        writeFileSync(join(clone, "more.txt"), "more\n");
        box.git(clone, ["add", "more.txt"]);
        box.git(clone, ["commit", "--quiet", "-m", "more"]);
        const refused = box.toli(["push", "alpha"]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(`projects/alpha is held (jawan run ${TRAIN} works in it)`);
    });

    /** Task T1, active with workspace pinned to `clone` and live native agent AlphaTrain, plus `fields`. */
    function pinnedTask(box: Sandbox, clone: string, fields: Record<string, unknown> = {}): void {
        box.ok(["task", "add", "alpha", "Release train"]);
        const backlogFile = join(box.root, "data", "backlog.json");
        const backlog = JSON.parse(readFileSync(backlogFile, "utf8")) as { tasks: Record<string, unknown>[] };
        Object.assign(backlog.tasks[0] ?? {}, {
            status: "active",
            agent: "AlphaTrain",
            agentSession: { agent: "AlphaTrain", pid: process.pid },
            dispatchedAt: new Date().toISOString(),
            workspace: { strategy: "same-branch", path: clone, branch: "nightly", base: "main" },
            ...fields,
        });
        writeFileSync(backlogFile, JSON.stringify(backlog));
    }

    test("a live native jawan's task pinned to the clone holds it, except for a push naming that task", () => {
        const { box, clone } = machine("nightly");
        pinnedTask(box, clone);

        const refused = box.toli(["push", "alpha"]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain("projects/alpha is held (T1's jawan AlphaTrain works in it)");
        expect(box.ok(["push", "alpha", "--task", "T1"])).toContain("push log:");
    });

    // T308: a task in `task wait` held its pinned checkout, so a push was refused while its jawan only waited.
    test("a pinned task whose jawan waits on something holds no checkout", () => {
        const { box, clone, origin } = machine("nightly");
        pinnedTask(box, clone, { waitingOn: "T281 to finish" });

        expect(box.ok(["push", "alpha"])).toContain("push log:");
        expect(onOrigin(box, origin, "nightly")).toContain("nightly");
    });

    // T308: `task start <id> --agent none` recorded an agent named "none", read as a live native subagent.
    test("a pinned task whose agent was cleared with --agent none holds no checkout", () => {
        const { box, clone, origin } = machine("nightly");
        pinnedTask(box, clone);
        box.ok(["task", "start", "T1", "--agent", "none"]);
        const backlog = JSON.parse(readFileSync(join(box.root, "data", "backlog.json"), "utf8")) as {
            tasks: Record<string, unknown>[];
        };
        expect(backlog.tasks[0]?.agent).toBeUndefined();
        expect(backlog.tasks[0]?.agentSession).toBeUndefined();

        expect(box.ok(["push", "alpha"])).toContain("push log:");
        expect(onOrigin(box, origin, "nightly")).toContain("nightly");
    });

    // T4046: a train that tagged hands the clone back (switches it off its branch) and goes on with post-tag steps that
    // never touch it; its live jawan still held the clone by path, so a task's push in the clone was refused.
    test("a pinned task holds the clone only while the clone is on the task's recorded branch", () => {
        const { box, clone, origin } = machine("nightly");
        pinnedTask(box, clone);
        box.git(clone, ["switch", "--quiet", "-c", "fix-777"]);
        expect(box.ok(["push", "alpha"])).toContain("push log:");
        expect(onOrigin(box, origin, "fix-777")).toContain("fix-777");

        box.git(clone, ["switch", "--quiet", "nightly"]);
        const refused = box.toli(["push", "alpha"]);
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain("projects/alpha is held (T1's jawan AlphaTrain works in it)");
    });

    test("a new jawan on the task drops an earlier run's same-branch record the clone has left", () => {
        const read = (box: Sandbox): unknown => {
            const backlog: unknown = JSON.parse(readFileSync(join(box.root, "data", "backlog.json"), "utf8"));
            if (
                typeof backlog !== "object" ||
                backlog === null ||
                !("tasks" in backlog) ||
                !Array.isArray(backlog.tasks)
            )
                throw new Error("data/backlog.json has no tasks list");
            const [task] = backlog.tasks;
            return typeof task === "object" && task !== null && "workspace" in task ? task.workspace : undefined;
        };
        const stale = machine("nightly");
        pinnedTask(stale.box, stale.clone, {
            workspace: { strategy: "same-branch", path: stale.clone, branch: "release/v1.0.0", base: null },
        });
        stale.box.ok(["task", "start", "T1", "--agent", "AlphaTrain2"]);
        expect(read(stale.box)).toBeUndefined();

        const current = machine("nightly");
        pinnedTask(current.box, current.clone);
        current.box.ok(["task", "start", "T1", "--agent", "AlphaTrain2"]);
        expect(read(current.box)).toEqual({
            strategy: "same-branch",
            path: current.clone,
            branch: "nightly",
            base: "main",
        });

        const kept = { strategy: "same-branch", path: "", branch: "release/v1.0.0", base: null, pinned: true };
        const pin = machine("nightly");
        pinnedTask(pin.box, pin.clone, { workspace: { ...kept, path: pin.clone } });
        pin.box.ok(["task", "start", "T1", "--agent", "AlphaTrain2"]);
        expect(read(pin.box)).toEqual({ ...kept, path: pin.clone });
    });

    // T4675: a running push held nothing while its pre-push hook ran, so a catch-up merged under it.
    test("a running push holds its checkout through its pre-push hook, even a failing one, and another push waits", () => {
        const { box, clone } = machine("nightly");
        const held = join(box.root, ".held");
        const second = join(box.root, ".second");
        // The second push runs this hook too when it is not refused, or waits for the slot this one holds: it stops
        // in its hook, and gives up after 30 s, instead of pushing again.
        writeFileSync(
            join(clone, ".git", "hooks", "pre-push"),
            `#!/bin/sh\n[ -n "$SECOND_PUSH" ] && exit 1\ncat "${box.root}"/state/checkout-holds/*.json > "${held}"\n` +
                `SECOND_PUSH=1 perl -e 'alarm 30; exec @ARGV' "${process.execPath}" "${TOLI_BIN}" push alpha ` +
                `> "${second}" 2>&1\nexit 1\n`,
            { mode: 0o755 },
        );
        const first = box.toli(["push", "alpha"]);
        expect(first.code).not.toBe(0);
        const hold = JSON.parse(readFileSync(held, "utf8")) as { pid: number; dir: string; branch: string };
        expect(hold).toMatchObject({ kind: "push", dir: clone, branch: "nightly" });
        expect(readFileSync(second, "utf8")).toContain(
            `refusing to push alpha: projects/alpha is held (bin/toli push pid ${hold.pid} of nightly works in it)`,
        );
        expect(readdirSync(join(box.root, "state", "checkout-holds"))).toEqual([]);
    });

    test("a push record of a live process holds the checkout; a gone one's does not", async () => {
        const { box, clone, origin } = machine("nightly");
        const other = livePid();
        try {
            holdRecord(box, "push", other, clone, "nightly");
            const refused = box.toli(["push", "alpha"]);
            expect(refused.code).not.toBe(0);
            expect(refused.stderr).toContain(
                `projects/alpha is held (bin/toli push pid ${other.pid} of nightly works in it)`,
            );
            expect(onOrigin(box, origin, "nightly")).toBe("");
        } finally {
            await other.kill();
        }
        expect(box.ok(["push", "alpha"])).toContain("push log:");
    });

    // T4680: a gate tests the tree a push may attach to (`push --gate`); only a merge or switch must wait for it.
    test("a running gate's record never refuses a push of its checkout", async () => {
        const { box, clone } = machine("nightly");
        const gate = livePid();
        try {
            holdRecord(box, "gate", gate, clone, "nightly");
            expect(box.ok(["push", "alpha"])).toContain("push log:");
        } finally {
            await gate.kill();
        }
    });
});
