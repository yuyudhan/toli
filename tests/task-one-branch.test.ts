// One task, one branch (T1406): in a worktree-per-task project, `commit --branch <b>` naming a second branch beside the
// task's is refused saying "one task per branch", and a rename or re-cut toli follows (the old branch deleted, or
// renamed back and forth) never moves the task's branch without a note on the task naming the old and new branch.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

// Each test runs several real bin/toli commits; one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

const RECORDED = "toli/m1/T1-fix-camera";
const AT = "2026-12-02T09:00:00.000Z";

/** Coordinator m1 with project `app` on worktree-per-task and task T1 prepared; returns T1's worktree. */
function setup(): { box: Sandbox; work: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    box.ok(["task", "add", "app", "Fix camera"]);
    box.ok(["workspace", "prepare", "T1"]);
    return { box, work: join(box.root, "projects", ".worktrees", "app", "T1") };
}

function shown(box: Sandbox): { notes: string[]; workspace?: { branch: string | null } } {
    return JSON.parse(box.ok(["task", "show", "T1", "--json"]));
}

/** `commit --task T1` of a new file `name` (plus `extra` flags) as of AT. */
function commit(box: Sandbox, work: string, name: string, extra: string[] = []) {
    writeFileSync(join(work, name), `${name}\n`);
    return box.toli(["commit", "app", "--task", "T1", ...extra, "-m", name, "--", name], { now: AT });
}

describe("one task, one branch", () => {
    test("commit --branch naming a second branch beside the task's is refused: one task per branch", () => {
        const { box, work } = setup();
        box.git(work, ["switch", "--no-track", "-c", "PROJ-2-lens", "origin/main"]);
        const start = box.git(work, ["rev-parse", "PROJ-2-lens"]);
        const result = commit(box, work, "lens.txt", ["--branch", "PROJ-2-lens"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(
            `T1 follows one branch, "${RECORDED}", and --branch names "PROJ-2-lens": one task per branch`,
        );
        expect(result.stderr).toContain("Never delete, rename or re-cut T1's branch to get past this");
        expect(box.git(work, ["rev-parse", "PROJ-2-lens"])).toBe(start);
        expect(shown(box).workspace?.branch).toBe(RECORDED);
    });

    test("commit --branch <new> --from <base> from a task's workspace is refused too: one task per branch", () => {
        const { box, work } = setup();
        const result = commit(box, work, "lens.txt", ["--branch", "PROJ-2-lens", "--from", "origin/main"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(
            `T1 follows one branch, "${RECORDED}", and --branch names "PROJ-2-lens": one task per branch`,
        );
        expect(box.git(work, ["for-each-ref", "refs/heads/PROJ-2-lens"])).toBe("");
    });

    test("a re-cut over a deleted branch and renames back and forth each leave a note on the task", () => {
        const { box, work } = setup();
        box.git(work, ["switch", "--no-track", "-c", "PROJ-2-lens", "origin/main"]);
        box.git(work, ["branch", "-D", RECORDED]);
        expect(commit(box, work, "a.txt").code).toBe(0);
        box.git(work, ["branch", "-m", "PROJ-3-zoom"]);
        expect(commit(box, work, "b.txt").code).toBe(0);
        box.git(work, ["branch", "-m", "PROJ-2-lens"]);
        expect(commit(box, work, "c.txt").code).toBe(0);

        const task = shown(box);
        expect(task.workspace?.branch).toBe("PROJ-2-lens");
        expect(task.notes.filter((note) => note.startsWith("branch "))).toEqual([
            `branch "${RECORDED}" -> "PROJ-2-lens" (re-cut, ${AT})`,
            `branch "PROJ-2-lens" -> "PROJ-3-zoom" (renamed, ${AT})`,
            `branch "PROJ-3-zoom" -> "PROJ-2-lens" (renamed, ${AT})`,
        ]);
    });
});
