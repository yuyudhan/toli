// T4926: a done or dropped task waits on nothing. Closing it (done, drop, handback, a delegate's done) moves its
// `waitingOn` into its notes, and a record closed before that (here or in another machine's copy) never shows a wait,
// so no fleet check, job prompt input or digest line chases finished work.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BacklogFile, Task } from "../src/records/backlog.ts";
import { storeCopy } from "../src/records/fleet-tasks.ts";
import { brief, pair } from "./delegate-fixture.ts";
import { inProcess, type Sandbox, sandbox, withProject } from "./helpers.ts";

const WAIT = "m3 push on PASS";

function project(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "alpha");
    return box;
}

/** A task closed by an older toli, its wait left behind. */
function closedWithWait(id: string, status: "done" | "dropped"): Task {
    return {
        id,
        project: "alpha",
        title: `closed ${id}`,
        shape: "ship",
        status,
        notes: [],
        waitingOn: WAIT,
        createdAt: "2026-12-02T20:00:00.000Z",
        updatedAt: "2026-12-02T23:03:00.000Z",
        doneAt: "2026-12-02T23:03:00.000Z",
    };
}

/** The backlog as written to data/backlog.json, not as loadBacklog reads it. */
function stored(box: Sandbox): BacklogFile {
    return JSON.parse(readFileSync(join(box.root, "data", "backlog.json"), "utf8")) as BacklogFile;
}

/** Each of `closed` keeps no wait and names the old one in its notes. */
function expectWaitNoted(closed: Task[]): void {
    expect(closed.length).toBeGreaterThan(0);
    for (const task of closed) {
        expect(task.waitingOn).toBeUndefined();
        expect(task.notes.some((note) => note.includes(WAIT))).toBe(true);
    }
}

describe("closing a task ends its wait", () => {
    test("task done and task drop clear waitingOn and keep it in the notes", () => {
        const box = project();
        box.ok(["task", "add", "alpha", "One"]);
        box.ok(["task", "add", "alpha", "Two"]);
        for (const id of ["T1", "T2"]) {
            box.ok(["task", "start", id, "--agent", "jawan-1"]);
            box.ok(["task", "wait", id, "--on", WAIT]);
        }
        expect(box.ok(["task", "done", "T1"])).not.toContain("waiting on");
        expect(box.ok(["task", "drop", "T2", "--reason", "not needed"])).not.toContain("waiting on");
        expectWaitNoted(stored(box).tasks);
    });

    test("a delegate's done closes the --for task with no wait left", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        m1.ok(["delegate", "m2", "do it", "--brief", brief(m1), "--for", "T1"]);
        m1.ok(["task", "wait", "T1", "--on", WAIT]);
        m2.ok(["task", "done", "T1"]);
        expect(stored(m1).tasks[0]?.status).toBe("done");
        expectWaitNoted(stored(m1).tasks);
    });

    test("a task closed with its wait left by an older toli shows no wait and loses it on the next write", () => {
        const box = project();
        const file = join(box.root, "data", "backlog.json");
        const backlog: BacklogFile = {
            nextId: 3,
            tasks: [closedWithWait("T1", "done"), closedWithWait("T2", "dropped")],
        };
        writeFileSync(file, JSON.stringify(backlog));
        expect(box.ok(["task", "list"])).not.toContain("waiting on");
        expect(box.ok(["task", "show", "T1"])).not.toContain("waiting on");
        expect(box.ok(["task", "list", "--json"])).not.toContain('"waitingOn"');
        box.ok(["task", "add", "alpha", "Three"]);
        expectWaitNoted(stored(box).tasks.slice(0, 2));
    });

    test("another machine's copy closed with its wait left shows no wait in the fleet list", () => {
        const { m1, down } = pair();
        down();
        inProcess(m1.root, () => {
            expect(storeCopy("m2", new Date().toISOString(), [closedWithWait("T36", "done")])).toBe(true);
        });
        const text = m1.ok(["task", "list", "--fleet", "--cached", "--status", "done"]);
        expect(text).toContain("m2/T36\tdone");
        expect(text).not.toContain("waiting on");
        expect(m1.ok(["task", "list", "--fleet", "--cached", "--status", "done", "--json"])).not.toContain(
            '"waitingOn"',
        );
    });
});
