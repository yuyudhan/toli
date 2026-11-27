import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { withProject } from "./helpers.ts";
import { brief, coordinator, spawnJson, waitFor } from "./jawan-fixture.ts";

// The spawn test waits on a detached run (separate OS processes); a loaded machine passes Bun's 5 s default.
setDefaultTimeout(30_000);

type TaskJson = {
    id: string;
    project: string;
    title: string;
    notes: string[];
    status: string;
    workspace?: unknown;
};
type ProjectJson = { name: string };

describe("toli as a built-in project", () => {
    test("task add toli works with no project registered, and the task is filed under toli", () => {
        const box = coordinator();
        expect(box.ok(["task", "add", "toli", "the digest drops a line", "--note", "seen twice"])).toBe("T1");
        const tasks = JSON.parse(box.ok(["task", "list", "--json"])) as TaskJson[];
        expect(tasks.map(({ id, project, title, notes }) => ({ id, project, title, notes }))).toEqual([
            { id: "T1", project: "toli", title: "the digest drops a line", notes: ["seen twice"] },
        ]);
    });

    test("task add toli keeps its --brief, saved under the toli project", () => {
        const box = coordinator();
        expect(box.ok(["task", "add", "toli", "a toli bug", "--brief", brief(box, "look at the digest")])).toBe("T1");
        const saved = join(box.root, "data", "projects", "toli", "briefs", "T1.md");
        expect(existsSync(saved)).toBe(true);
        expect(readFileSync(saved, "utf8")).toContain("look at the digest");
    });

    test("project path toli names toli's own checkout, and nothing is written to the registry", () => {
        const box = coordinator();
        expect(box.ok(["project", "path", "toli"])).toBe(box.root);
        box.ok(["task", "add", "toli", "a toli bug"]);
        expect(JSON.parse(box.ok(["project", "list", "--json"])) as ProjectJson[]).toEqual([]);
        expect(existsSync(join(box.root, "data", "projects.json"))).toBe(false);
    });

    test("an unknown project is still refused, for tasks, jobs and paths alike", () => {
        const box = coordinator();
        for (const argv of [
            ["task", "add", "nosuch", "anything"],
            ["project", "path", "nosuch"],
            ["job", "add", "j", "--cron", "0 9 * * *", "--prompt", "x", "--project", "nosuch"],
        ]) {
            const result = box.toli(argv);
            expect(result.code).toBe(1);
            expect(result.stderr).toContain('unknown project "nosuch"');
        }
    });

    test("another registered project keeps working beside it, and the registry gains no toli entry", () => {
        const box = coordinator();
        withProject(box, "dotfiles");
        expect(box.ok(["task", "add", "dotfiles", "tidy the shell config"])).toBe("T1");
        expect(box.ok(["task", "add", "toli", "a toli bug"])).toBe("T2");
        expect(box.ok(["project", "path", "dotfiles"])).toBe(join(box.root, "projects", "dotfiles"));
        const names = (JSON.parse(box.ok(["project", "list", "--json"])) as ProjectJson[]).map((p) => p.name);
        expect(names).toEqual(["dotfiles"]);
    });

    test("a toli checkout registered under another name keeps working under that name", () => {
        const box = coordinator();
        const clone = withProject(box, "toli-mirror");
        expect(box.ok(["task", "add", "toli-mirror", "work in the mirror"])).toBe("T1");
        expect(box.ok(["project", "path", "toli-mirror"])).toBe(clone);
        expect(box.ok(["task", "add", "toli", "work in toli itself"])).toBe("T2");
        expect(box.ok(["project", "path", "toli"])).toBe(box.root);
    });

    test("a project registered as toli takes the name's place", () => {
        const box = coordinator();
        const clone = withProject(box, "toli");
        expect(box.ok(["project", "path", "toli"])).toBe(clone);
        expect(box.ok(["task", "add", "toli", "work in the registered clone"])).toBe("T1");
        box.stub("omp", "true");
        expect(box.ok(["spawn", "--dry-run", "--task", "T1", "--harness", "omp", "--brief", brief(box)])).toContain(
            `in ${clone} for T1`,
        );
    });

    test("job add accepts --project toli", () => {
        const box = coordinator();
        box.ok(["job", "add", "self-check", "--cron", "0 9 * * *", "--prompt", "look at toli", "--project", "toli"]);
        expect(box.ok(["job", "list"])).toContain("self-check");
    });

    test("a job on toli is not reported as missing its project", () => {
        const box = coordinator();
        box.ok(["job", "add", "self-check", "--cron", "0 9 * * *", "--prompt", "look at toli", "--project", "toli"]);
        expect(box.toli(["digest"]).stdout).not.toContain("is not registered here");
    });

    test("workspace prepare says a toli task has no workspace to prepare", () => {
        const box = coordinator();
        box.ok(["task", "add", "toli", "fix a toli bug"]);
        const result = box.toli(["workspace", "prepare", "T1"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("built-in toli project");
    });

    test("a toli task's jawan runs in toli's own checkout, with no workspace prepared", async () => {
        const box = coordinator();
        box.ok(["task", "add", "toli", "fix a toli bug"]);
        box.stub("omp", 'echo "cwd=$(pwd)"');
        expect(box.ok(["spawn", "--dry-run", "--task", "T1", "--harness", "omp", "--brief", brief(box)])).toContain(
            `in ${box.root} for T1`,
        );
        const started = spawnJson(box, ["--harness", "omp", "--task", "T1", "--brief", brief(box)]);
        expect(started.project).toBe("toli");
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(done.cwd).toBe(box.root);
        expect(await Bun.file(done.logPath).text()).toContain(`cwd=${realpathSync(box.root)}`);
        const task = (JSON.parse(box.ok(["task", "list", "--json"])) as TaskJson[])[0];
        expect(task?.workspace).toBeUndefined();
    });
});
