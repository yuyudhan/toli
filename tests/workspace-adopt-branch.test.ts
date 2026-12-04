// A task re-cut onto a branch of its own choosing while the old branch is kept, and dropping commits on purpose
// (already landed elsewhere), is not a rename or re-cut toli follows by itself: `workspace prepare T<n>
// --adopt-branch <name>` records it as the task's branch, so `commit --task` lands there instead of a jawan falling
// back to plain git (T5178). The old branch is left alone; a branch that does not exist, is the base, or belongs to
// another open task is refused (docs/projects.md "Workspace strategy").
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

const RECORDED = "toli/m1/T1-fix-camera";

/** Coordinator m1, project `app` on worktree-per-task, T1 prepared with one commit; returns T1's worktree. */
function setup(): { box: Sandbox; work: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    box.ok(["task", "add", "app", "Fix camera"]);
    box.ok(["workspace", "prepare", "T1"]);
    const work = join(box.root, "projects", ".worktrees", "app", "T1");
    commitFile(box, work, "a.txt");
    return { box, work };
}

function commitFile(box: Sandbox, work: string, file: string): string {
    writeFileSync(join(work, file), `${file}\n`);
    return box.ok(["commit", "app", "--task", "T1", "-m", file, "--", file]);
}

function recordedBranch(box: Sandbox): unknown {
    const tasks = JSON.parse(box.ok(["task", "list", "--json"])) as { id: string; workspace?: { branch: unknown } }[];
    return tasks.find((entry) => entry.id === "T1")?.workspace?.branch;
}

/** `workspace prepare T1 --adopt-branch <name>` fails saying `why`, and T1 keeps its recorded branch. */
function adoptRefused(box: Sandbox, name: string, why: string): void {
    const result = box.toli(["workspace", "prepare", "T1", "--adopt-branch", name]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`refusing to adopt "${name}" as T1's branch: ${why}`);
    expect(recordedBranch(box)).toBe(RECORDED);
}

describe("workspace prepare --adopt-branch", () => {
    test("a re-cut beside the kept old branch, dropping its commits, is adopted and takes the commit", () => {
        const { box, work } = setup();
        const oldTip = box.git(work, ["rev-parse", RECORDED]);
        box.git(work, ["switch", "--no-track", "-c", "fix/camera", "origin/main"]);

        writeFileSync(join(work, "b.txt"), "b\n");
        const refused = box.toli(["commit", "app", "--task", "T1", "-m", "b", "--", "b.txt"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`"${RECORDED}" still exists, so "fix/camera" is a second branch beside it`);
        expect(refused.stderr).toContain("bin/toli workspace prepare T1 --adopt-branch fix/camera");

        const adopted = box.toli(["workspace", "prepare", "T1", "--adopt-branch", "fix/camera"]);
        expect(adopted.code).toBe(0);
        expect(adopted.stdout).toContain(`on fix/camera`);
        expect(recordedBranch(box)).toBe("fix/camera");
        expect(box.ok(["task", "show", "T1"])).toContain(`branch "${RECORDED}" -> "fix/camera" (adopted`);

        const sha = box.ok(["commit", "app", "--task", "T1", "-m", "b", "--", "b.txt"]);
        expect(box.git(work, ["rev-parse", "fix/camera"])).toBe(sha);
        expect(box.git(work, ["rev-parse", RECORDED])).toBe(oldTip);
    });

    test("a branch that does not exist is refused", () => {
        const { box } = setup();
        adoptRefused(box, "fix/nowhere", `no branch "fix/nowhere" exists`);
    });

    test("a branch the workspace is not on is refused", () => {
        const { box, work } = setup();
        box.git(work, ["branch", "fix/camera", "origin/main"]);
        adoptRefused(box, "fix/camera", `the workspace is on "${RECORDED}"`);
    });

    test("the base branch is refused", () => {
        const { box, work } = setup();
        box.git(work, ["switch", "--ignore-other-worktrees", "main"]);
        adoptRefused(box, "main", `"main" is the project's base or working branch`);
    });

    test("another open task's branch is refused", () => {
        const { box, work } = setup();
        box.ok(["task", "add", "app", "Fix lens"]);
        box.ok(["workspace", "prepare", "T2"]);
        box.git(work, ["switch", "--ignore-other-worktrees", "toli/m1/T2-fix-lens"]);
        adoptRefused(box, "toli/m1/T2-fix-lens", `"toli/m1/T2-fix-lens" is T2's branch`);
    });
});
