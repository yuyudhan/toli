// A task branch re-cut in its workspace (`git switch -c <new>`, the old branch deleted after) is followed like a
// rename (T924): `commit --task` commits on the branch the task's worktree is actually on, records it on the task and
// says so, as long as the new branch carries the task's work. It still refuses an unrelated branch: a detached HEAD,
// the base branch, a branch another task or worktree holds, history apart from the base, or one dropping the task's
// commits (docs/projects.md "Workspace strategy").
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

const RECORDED = "toli/m1/T1-fix-camera";

/** Coordinator m1 with project `app` on `workspace` and task T1 prepared; returns the clone and T1's workspace. */
function setup(workspace: string): { box: Sandbox; clone: string; work: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", workspace]);
    box.ok(["task", "add", "app", "Fix camera"]);
    box.ok(["workspace", "prepare", "T1"]);
    const work = workspace === "worktree-per-task" ? join(box.root, "projects", ".worktrees", "app", "T1") : clone;
    return { box, clone, work };
}

function recordedBranch(box: Sandbox, id: string): unknown {
    const tasks = JSON.parse(box.ok(["task", "list", "--json"])) as { id: string; workspace?: { branch: unknown } }[];
    return tasks.find((entry) => entry.id === id)?.workspace?.branch;
}

/** Commit `file` through toli on T1; returns the commit's sha. */
function commitFile(box: Sandbox, work: string, file: string): string {
    writeFileSync(join(work, file), `${file}\n`);
    return box.ok(["commit", "app", "--task", "T1", "-m", file, "--", file]);
}

/** `commit --task T1` of a new file is refused with `why`, and T1 keeps its recorded branch. */
function refused(box: Sandbox, work: string, why: string): void {
    writeFileSync(join(work, "more.txt"), "more\n");
    const result = box.toli(["commit", "app", "--task", "T1", "-m", "more", "--", "more.txt"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`but T1's branch is "${RECORDED}"`);
    expect(result.stderr).toContain(why);
    expect(recordedBranch(box, "T1")).toBe(RECORDED);
}

describe("commit --task follows a re-cut task branch", () => {
    test("a renamed branch (git branch -m) takes the commit and is recorded, with a message", () => {
        const { box, work } = setup("worktree-per-task");
        box.git(work, ["branch", "-m", "app/PROJ-9-camera"]);
        writeFileSync(join(work, "b.txt"), "b\n");
        const result = box.toli(["commit", "app", "--task", "T1", "-m", "b", "--", "b.txt"]);
        expect(result.code).toBe(0);
        expect(box.git(work, ["rev-parse", "app/PROJ-9-camera"])).toBe(result.stdout.trim());
        expect(result.stderr).toContain(`T1's branch is now "app/PROJ-9-camera" (renamed from "${RECORDED}")`);
        expect(recordedBranch(box, "T1")).toBe("app/PROJ-9-camera");
    });

    test("a branch cut from the task's tip, the old one deleted, takes the commit and is recorded", () => {
        const { box, work } = setup("worktree-per-task");
        commitFile(box, work, "a.txt");
        box.git(work, ["switch", "-c", "app/PROJ-9-camera"]);
        box.git(work, ["branch", "-D", RECORDED]);

        writeFileSync(join(work, "b.txt"), "b\n");
        const result = box.toli(["commit", "app", "--task", "T1", "-m", "b", "--", "b.txt"]);
        expect(result.code).toBe(0);
        expect(box.git(work, ["rev-parse", "app/PROJ-9-camera"])).toBe(result.stdout.trim());
        expect(result.stderr).toContain(`T1's branch is now "app/PROJ-9-camera" (re-cut from "${RECORDED}")`);
        expect(recordedBranch(box, "T1")).toBe("app/PROJ-9-camera");
    });

    test("a branch re-cut from the base with the task's commits cherry-picked is followed", () => {
        const { box, work } = setup("worktree-per-task");
        const first = commitFile(box, work, "a.txt");
        box.git(work, ["switch", "--no-track", "-c", "fix/camera", "origin/main"]);
        box.git(work, ["cherry-pick", first]);
        box.git(work, ["branch", "-D", RECORDED]);

        const sha = commitFile(box, work, "b.txt");
        expect(box.git(work, ["rev-parse", "fix/camera"])).toBe(sha);
        expect(recordedBranch(box, "T1")).toBe("fix/camera");
    });

    test("a re-cut in a branch-per-task clone is followed", () => {
        const { box, work } = setup("branch-per-task");
        box.git(work, ["switch", "-c", "fix/camera"]);
        box.git(work, ["branch", "-D", RECORDED]);
        const sha = commitFile(box, work, "b.txt");
        expect(box.git(work, ["rev-parse", "fix/camera"])).toBe(sha);
        expect(recordedBranch(box, "T1")).toBe("fix/camera");
    });
});

describe("commit --task still refuses an unrelated branch", () => {
    test("a detached HEAD", () => {
        const { box, work } = setup("worktree-per-task");
        box.git(work, ["switch", "--detach"]);
        refused(box, work, "a detached HEAD is no branch to commit on");
    });

    test("a second branch while the recorded one still exists", () => {
        const { box, work } = setup("worktree-per-task");
        box.git(work, ["switch", "-c", "scratch"]);
        refused(box, work, `"${RECORDED}" still exists, so "scratch" is a second branch beside it`);
    });

    test("a re-cut that drops the task's commits", () => {
        const { box, work } = setup("worktree-per-task");
        commitFile(box, work, "a.txt");
        box.git(work, ["switch", "--no-track", "-c", "fix/camera", "origin/main"]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"fix/camera" does not carry ${RECORDED}'s commits`);
    });

    test("a fresh branch cut by hand beside the kept old one is refused, naming --drop-commits", () => {
        const { box, work } = setup("worktree-per-task");
        commitFile(box, work, "a.txt");
        const oldTip = box.git(work, ["rev-parse", RECORDED]);
        box.git(work, ["switch", "--no-track", "-c", "fix/camera-r2", "origin/main"]);
        refused(box, work, "bin/toli workspace prepare T1 --rebase-to <base branch> --new-branch --drop-commits");
        expect(box.git(work, ["rev-parse", RECORDED])).toBe(oldTip);
    });

    test("a branch not cut from the task's branch (an orphan)", () => {
        const { box, work } = setup("worktree-per-task");
        box.git(work, ["switch", "--orphan", "fix/camera"]);
        writeFileSync(join(work, "o.txt"), "o\n");
        box.git(work, ["add", "o.txt"]);
        box.git(work, ["commit", "-m", "orphan"]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"fix/camera" is neither a rename of ${RECORDED} (git branch -m) nor cut from it`);
    });

    test("a re-cut moved onto history apart from the base", () => {
        const { box, work } = setup("worktree-per-task");
        box.git(work, ["switch", "-c", "fix/camera"]);
        const apart = box.git(work, ["commit-tree", "HEAD^{tree}", "-m", "apart"]);
        box.git(work, ["reset", "--hard", apart]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"fix/camera" shares no history with main`);
    });

    test("the base branch", () => {
        const { box, work } = setup("branch-per-task");
        box.git(work, ["switch", "main"]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"main" is the project's base or working branch`);
    });

    test("another live task's branch, checked out in its worktree too", () => {
        const { box, work } = setup("worktree-per-task");
        box.ok(["task", "add", "app", "Fix lens"]);
        box.ok(["workspace", "prepare", "T2"]);
        box.git(work, ["switch", "--ignore-other-worktrees", "toli/m1/T2-fix-lens"]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"toli/m1/T2-fix-lens" is T2's branch`);
    });

    test("a branch checked out in another worktree", () => {
        const { box, clone, work } = setup("worktree-per-task");
        box.git(clone, ["branch", "side", "origin/main"]);
        box.git(clone, ["worktree", "add", join(box.root, "side"), "side"]);
        box.git(work, ["switch", "--ignore-other-worktrees", "side"]);
        box.git(work, ["branch", "-D", RECORDED]);
        refused(box, work, `"side" is checked out in another worktree`);
    });
});
