// Small `task` CLI gaps leads hit when following orders literally: `task wait` on a held task, refusals that name the
// state a command needs, `task show <id>`, and `task add --shape verify`.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadBacklog, taskCommand } from "../src/records/backlog.ts";
import { commandIn, inProcess, type Sandbox, sandbox, withProject } from "./helpers.ts";

function project(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "alpha");
    return box;
}

const HOLD = ["--question", "Which store?", "--option", "Postgres => one database", "--option", "SQLite => embed it"];

describe("task wait", () => {
    test("a held task records the wait and stays held, its question still open", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        task(["add", "alpha", "One"]);
        task(["hold", "T1", ...HOLD]);
        expect(task(["wait", "T1", "--on", "T9 on m2"])).toBe(
            "T1\theld\talpha\tship\tOne\t(question: Which store?; waiting on: T9 on m2)",
        );
        inProcess(box.root, () =>
            expect(loadBacklog().tasks[0]).toMatchObject({
                status: "held",
                question: "Which store?",
                waitingOn: "T9 on m2",
            }),
        );
        expect(box.ok(["needs"])).toContain("Which store?");
    });

    test("a done or dropped task is refused, naming the open states and the reopen", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        task(["add", "alpha", "One"]);
        task(["add", "alpha", "Two"]);
        task(["done", "T1"]);
        task(["drop", "T2"]);
        expect(() => task(["wait", "T1", "--on", "x"])).toThrow(
            "T1 is done; only a queued, active or held task can wait: reopen it first with bin/toli task start T1 --reopen",
        );
        expect(() => task(["wait", "T2", "--on", "x"])).toThrow("T2 is dropped; only a queued, active or held task");
        inProcess(box.root, () =>
            expect(loadBacklog().tasks.map((entry) => entry.waitingOn)).toEqual([undefined, undefined]),
        );
    });
});

describe("task answer", () => {
    test("a task that is not held is refused, naming the held state an answer needs", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        task(["add", "alpha", "One"]);
        task(["done", "T1"]);
        expect(() => task(["answer", "T1", "yes"])).toThrow(
            'T1 is done, not waiting on an answer: only a held task takes one (a question first: bin/toli task hold T1 --question "...")',
        );
    });
});

describe("task show", () => {
    test("prints the task line and every recorded field, the brief and notes included", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        task(["add", "alpha", "One", "--note", "from chat\nsecond line"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), "TOLI_BRIEF v1\n");
        task(["start", "T1", "--agent", "jawan-1"]);
        task(["hold", "T1", ...HOLD, "--recommend", "2", "--blocks", "T2"]);
        const shown = task(["show", "t1"]).split("\n");
        expect(shown[0]).toBe("T1\theld\talpha\tship\tOne\t(question: Which store?; agent: jawan-1)");
        expect(shown).toContain("- question: Which store?");
        expect(shown).toContain("- options: 1. Postgres => one database; 2. SQLite => embed it");
        expect(shown).toContain("- recommend: SQLite");
        expect(shown).toContain("- blocks: T2");
        expect(shown).toContain("- brief: data/projects/alpha/briefs/T1.md");
        expect(shown).toContain("- notes:");
        expect(shown).toContain("  - from chat");
        expect(shown).toContain("    second line");
        expect(shown.some((line) => line.startsWith("- created: "))).toBe(true);
        expect(shown.some((line) => line.startsWith("- started: "))).toBe(true);
    });

    test("--json prints the task record; an unknown id is refused", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        task(["add", "alpha", "One"]);
        expect(JSON.parse(task(["show", "T1", "--json"]))).toMatchObject({ id: "T1", status: "queued", title: "One" });
        expect(() => task(["show", "T9"])).toThrow('unknown task "T9"');
        expect(() => task(["show"])).toThrow("id");
    });
});

describe("task add --shape verify", () => {
    test("records verify work (ship shape, marked verify) and lists it as verify", () => {
        const box = project();
        const task = commandIn(box.root, taskCommand);
        expect(task(["add", "alpha", "Check T1", "--shape", "verify"])).toBe("T1");
        inProcess(box.root, () =>
            expect(loadBacklog().tasks[0]).toMatchObject({ shape: "ship", verify: true, status: "queued" }),
        );
        expect(task(["list"])).toBe("T1\tqueued\talpha\tverify\tCheck T1");
        expect(() => task(["add", "alpha", "Two", "--shape", "build"])).toThrow(
            "--shape must be ship, scout or verify",
        );
    });

    test("a spawn for a verify task runs verify work", () => {
        const box = project();
        box.ok(["task", "add", "alpha", "Check T1", "--shape", "verify"]);
        box.stub("omp", "true");
        expect(box.ok(["spawn", "--dry-run", "--harness", "omp", "--task", "T1"])).toContain(
            "work verify (omp subagent: toli-verify)",
        );
    });
});
