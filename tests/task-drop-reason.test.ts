// A dropped task says why: `task drop --reason/--note`, `task note` and `task handback` record it on the task, and
// `task show` and `task list --json` show it.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, delegated, inbox, parent, trio } from "./delegate-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

type Task = { id: string; status: string; notes: string[]; dropReason?: string; handedBack?: string };

function box(): Sandbox {
    const sandboxed = sandbox();
    sandboxed.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(sandboxed, "alpha");
    return sandboxed;
}

function listed(sandboxed: Sandbox): Task[] {
    return JSON.parse(sandboxed.ok(["task", "list", "--json"])) as Task[];
}

describe("task drop records why", () => {
    test("--reason is stored on the task and noted, --note is added as a note, both shown", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "one"]);
        sandboxed.ok(["task", "add", "alpha", "two"]);
        const output = sandboxed.ok(["task", "drop", "T1", "--reason", "duplicate of T2", "--note", "see T2's brief"]);
        expect(output).toBe("T1\tdropped\talpha\tship\tone\t(reason: duplicate of T2)");
        const [task] = listed(sandboxed);
        expect(task).toMatchObject({ id: "T1", status: "dropped", dropReason: "duplicate of T2" });
        expect(task?.notes).toEqual(["dropped: duplicate of T2", "see T2's brief"]);
        const shown = JSON.parse(sandboxed.ok(["task", "show", "T1", "--json"])) as Task;
        expect(shown).toMatchObject({ id: "T1", dropReason: "duplicate of T2" });
        const lines = sandboxed.ok(["task", "show", "T1"]).split("\n");
        expect(lines[0]).toBe("T1\tdropped\talpha\tship\tone\t(reason: duplicate of T2)");
        expect(lines.slice(-3)).toEqual(["- notes:", "  - dropped: duplicate of T2", "  - see T2's brief"]);
        // A drop without a reason prints as before and stores none.
        expect(sandboxed.ok(["task", "drop", "T2"])).toBe("T2\tdropped\talpha\tship\ttwo");
        expect(listed(sandboxed)[1]?.dropReason).toBeUndefined();
    });

    test("an empty --reason or --note is refused and the task is unchanged", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "one"]);
        expect(sandboxed.toli(["task", "drop", "T1", "--reason", " "]).stderr).toContain(
            'task drop --reason needs the reason ("..." in words)',
        );
        expect(sandboxed.toli(["task", "drop", "T1", "--note", ""]).stderr).toContain(
            'task drop --note needs the note ("..." in words)',
        );
        expect(listed(sandboxed)[0]).toMatchObject({ status: "queued", notes: [] });
    });

    test("reopening a dropped task clears its drop reason", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "one"]);
        sandboxed.ok(["task", "drop", "T1", "--reason", "not needed"]);
        sandboxed.ok(["task", "start", "T1", "--reopen"]);
        const [task] = listed(sandboxed);
        expect(task?.status).toBe("active");
        expect(task?.dropReason).toBeUndefined();
        expect(task?.notes).toContain("dropped: not needed");
    });
});

describe("task note", () => {
    test("adds a note to any task, open or closed, and prints the task", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "one"]);
        expect(sandboxed.ok(["task", "note", "T1", "waits on the vendor's answer"])).toBe(
            "T1\tqueued\talpha\tship\tone",
        );
        sandboxed.ok(["task", "drop", "T1", "--reason", "vendor said no"]);
        sandboxed.ok(["task", "note", "t1", "asked again in a month"]);
        expect(listed(sandboxed)[0]?.notes).toEqual([
            "waits on the vendor's answer",
            "dropped: vendor said no",
            "asked again in a month",
        ]);
    });

    test("refuses an empty note, an unknown task and extra words", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "one"]);
        expect(sandboxed.toli(["task", "note", "T1"]).stderr).toContain("missing <note>");
        expect(sandboxed.toli(["task", "note", "T1", "  "]).stderr).toContain("task note needs the note in words");
        expect(sandboxed.toli(["task", "note", "T9", "x"]).stderr).toContain('unknown task "T9"');
        expect(sandboxed.toli(["task", "note", "T1", "a", "b"]).code).toBe(1);
        expect(listed(sandboxed)[0]?.notes).toEqual([]);
    });
});

describe("task handback records its reason as the drop reason", () => {
    test("the handed-back task carries the reason in dropReason and shows it", () => {
        const sandboxed = box();
        sandboxed.ok(["task", "add", "alpha", "delegated work"]);
        const file = join(sandboxed.root, "data", "backlog.json");
        const backlog = JSON.parse(readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
        for (const task of backlog.tasks)
            task.delegatedBy = { machine: "m0", id: "m0-1", at: new Date().toISOString() };
        writeFileSync(file, JSON.stringify(backlog));
        sandboxed.ok(["task", "handback", "T1", "--reason", "wrong machine"]);
        const [task] = listed(sandboxed);
        expect(task).toMatchObject({ status: "dropped", handedBack: "wrong machine", dropReason: "wrong machine" });
        expect(sandboxed.ok(["task", "show", "T1"]).split("\n")[0]).toContain("reason: wrong machine");
    });
});

describe("a delegated task's drop reason reaches its delegator", () => {
    test("the --for task notes it and the wake names it", () => {
        const { m1, m2 } = delegated();
        m2.ok(["task", "drop", "T1", "--reason", "already shipped upstream"]);
        expect(parent(m1).status).toBe("dropped");
        expect(parent(m1).notes).toContain("m2/T1: dropped: already shipped upstream");
        const wake = inbox(m1).find((item) => item.title === "m2/T1 dropped: the work");
        expect(readFileSync(wake?.path ?? "", "utf8")).toContain("- dropped: already shipped upstream");
    });
});

describe("a delegator's drop reason and note reach the owner", () => {
    test("the owner records them, shows them, and tells its own delegator; a fleet id is refused for task note", () => {
        const { m1, m2 } = delegated();
        expect(m1.ok(["task", "drop", "T1", "--reason", "plan changed", "--note", "see T9"])).toContain(
            "m2 dropped m2/T1 too",
        );
        const [owned] = JSON.parse(m2.ok(["task", "list", "--json"])) as Task[];
        expect(owned).toMatchObject({ status: "dropped", dropReason: "plan changed" });
        expect(owned?.notes.slice(-3)).toEqual([
            "m1/T1 was dropped by m1's lead while T1 was queued: the work is given up here too",
            "dropped: plan changed",
            "m1's note: see T9",
        ]);
        expect(m2.ok(["task", "show", "T1"])).toContain("(reason: plan changed; delegated by m1/T1)");
        const refused = m1.toli(["task", "note", "m2/T1", "x"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("m2's task: only its owner changes it");
    });

    test("a forwarder dropping its own copy with a reason sends nothing", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok(["delegate", "m3", "forwarded work", "--brief", brief(m2), "--for", "T1"]);
        const dropped = m2.ok(["task", "drop", "T1", "--reason", "mine only"]);
        expect(dropped).not.toContain("dropped m3/T1 too");
        expect((JSON.parse(m3.ok(["task", "list", "--json"])) as Task[])[0]).toMatchObject({ status: "queued" });
    });
});
