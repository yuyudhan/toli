// `--brief -` reads a brief from stdin, and `task add --brief <file|->` saves one as the task's brief file: the text is
// taken byte for byte, never through a shell, so backticks and `$(...)` in it stay text.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pair, tasks } from "./delegate-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";
import { coordinator } from "./jawan-fixture.ts";

// The spawn case starts a detached supervisor; a loaded machine passes Bun's 5 s default.
setDefaultTimeout(30_000);

/** A brief a shell would rewrite: command substitution in backticks and `$(...)`, and a variable. */
const LITERAL = "TOLI_BRIEF v1\nWork: ship\n\nRun `touch pwned` and $(touch pwned2), then print $HOME as text.\n";

function project(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "alpha");
    return box;
}

const savedBrief = (box: Sandbox, id: string): string =>
    readFileSync(join(box.root, "data", "projects", "alpha", "briefs", `${id}.md`), "utf8");

describe("task add --brief", () => {
    test("--brief - saves stdin as the task's brief byte for byte", () => {
        const box = project();
        expect(box.ok(["task", "add", "alpha", "literal", "--brief", "-"], { stdin: LITERAL })).toBe("T1");
        expect(savedBrief(box, "T1")).toBe(LITERAL);
        expect(existsSync(join(box.root, "pwned"))).toBe(false);
        expect(existsSync(join(box.root, "pwned2"))).toBe(false);
    });

    test("--brief <file> copies the file as the task's brief", () => {
        const box = project();
        const file = join(box.root, "draft.md");
        writeFileSync(file, LITERAL);
        expect(box.ok(["task", "add", "alpha", "from a file", "--brief", file])).toBe("T1");
        expect(savedBrief(box, "T1")).toBe(LITERAL);
    });

    test("a brief without the TOLI_BRIEF header, or nothing on stdin, adds no task", () => {
        const box = project();
        const bad = box.toli(["task", "add", "alpha", "bad", "--brief", "-"], { stdin: "do things\n" });
        expect(bad.code).toBe(1);
        expect(bad.stderr).toContain('the brief\'s first line must be "TOLI_BRIEF v1"');
        const empty = box.toli(["task", "add", "alpha", "empty", "--brief", "-"], { stdin: "" });
        expect(empty.code).toBe(1);
        expect(empty.stderr).toContain("--brief -: nothing on stdin");
        expect(box.toli(["task", "add", "alpha", "gone", "--brief", join(box.root, "absent.md")]).stderr).toContain(
            "brief file not found",
        );
        expect(JSON.parse(box.ok(["task", "list", "--json"]))).toEqual([]);
    });
});

describe("delegate --brief -", () => {
    test("sends stdin as the brief, literally", () => {
        const { m1, m2 } = pair();
        expect(m1.ok(["delegate", "m2", "literal work", "--brief", "-"], { stdin: LITERAL })).toContain(
            "delegated to m2/T1",
        );
        expect(tasks(m2)[0]).toMatchObject({ id: "T1", status: "queued" });
        expect(readFileSync(join(m2.root, "data", "projects", "toli", "briefs", "T1.md"), "utf8")).toContain(
            "Run `touch pwned` and $(touch pwned2), then print $HOME as text.",
        );
    });

    test("refuses an empty stdin before anything is sent", () => {
        const { m1, m2 } = pair();
        const run = m1.toli(["delegate", "m2", "nothing", "--brief", "-"], { stdin: "  \n" });
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("--brief -: nothing on stdin");
        expect(existsSync(join(m2.root, "data", "backlog.json"))).toBe(false);
    });
});

describe("spawn --brief -", () => {
    test("runs the jawan on the brief read from stdin, literally", () => {
        const box = coordinator();
        box.stub("omp", "true");
        const run = JSON.parse(
            box.ok(["spawn", "--harness", "omp", "--cwd", box.root, "--brief", "-", "--json"], { stdin: LITERAL }),
        ) as { briefPath: string };
        expect(readFileSync(run.briefPath, "utf8").startsWith(LITERAL)).toBe(true);
        expect(existsSync(join(box.root, "pwned"))).toBe(false);
    });
});
