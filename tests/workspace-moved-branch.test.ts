// A task worktree its dead jawan left off the task's branch (T684): the task is dispatched again (`bin/toli spawn
// --task`, which the tick's re-dispatch runs) instead of being held with "is on ..., not ...; ask what to do". A new
// branch naming the task (`<branch>-r2`, a second round) becomes the task's branch; a clean detached HEAD a branch
// holds goes back to the task's branch; anything that could lose work is still refused.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

const BRANCH = "toli/m1/T1-build-api";

/** Coordinator m1, worktree-per-task project `app` with T1 prepared, a stub omp and a brief; returns the worktree. */
function setup(): { box: Sandbox; worktree: string; brief: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    box.ok(["task", "add", "app", "Build API"]);
    box.ok(["workspace", "prepare", "T1"]);
    box.stub("omp", "echo done");
    const brief = join(box.root, "brief.md");
    writeFileSync(brief, "TOLI_BRIEF v1\nbuild it\n");
    return { box, worktree: join(box.root, "projects", ".worktrees", "app", "T1"), brief };
}

function redispatch(box: Sandbox, brief: string): { code: number; stderr: string; cwd: string | null } {
    const result = box.toli(["spawn", "--task", "T1", "--brief", brief, "--harness", "omp", "--json"]);
    if (result.code !== 0) return { code: result.code, stderr: result.stderr, cwd: null };
    // spawn --json prints the run record, whose cwd is where the jawan works.
    const spawned: { cwd: string } = JSON.parse(result.stdout);
    return { code: result.code, stderr: result.stderr, cwd: spawned.cwd };
}

function recordedBranch(box: Sandbox): unknown {
    const tasks = JSON.parse(box.ok(["task", "list", "--json"])) as { id: string; workspace?: { branch: unknown } }[];
    return tasks.find((entry) => entry.id === "T1")?.workspace?.branch;
}

describe("re-dispatch into a worktree whose branch moved", () => {
    test("a new branch naming the task (-r2) becomes the task's branch, and commit --task lands on it", () => {
        const { box, worktree, brief } = setup();
        writeFileSync(join(worktree, "api.txt"), "api\n");
        box.ok(["commit", "app", "--task", "T1", "-m", "api", "--", "api.txt"]);
        // The dead jawan started a second round on its own branch, beside the task's (no rename: both exist).
        box.git(worktree, ["switch", "-c", `${BRANCH}-r2`]);

        const run = redispatch(box, brief);
        expect(run.stderr).not.toContain("ask what to do");
        expect(run.code).toBe(0);
        expect(run.cwd).toBe(worktree);
        expect(recordedBranch(box)).toBe(`${BRANCH}-r2`);
        expect(box.git(worktree, ["branch", "--show-current"])).toBe(`${BRANCH}-r2`);

        writeFileSync(join(worktree, "more.txt"), "more\n");
        const sha = box.ok(["commit", "app", "--task", "T1", "-m", "more", "--", "more.txt"]);
        expect(box.git(worktree, ["rev-parse", `${BRANCH}-r2`])).toBe(sha);
    });

    test("a clean detached HEAD a branch holds is switched back to the task's branch", () => {
        const { box, worktree, brief } = setup();
        // A verifier checked out the commit it verified, then died.
        box.git(worktree, ["switch", "--detach", "main"]);

        const run = redispatch(box, brief);
        expect(run.stderr).not.toContain("ask what to do");
        expect(run.code).toBe(0);
        expect(box.git(worktree, ["branch", "--show-current"])).toBe(BRANCH);
        expect(recordedBranch(box)).toBe(BRANCH);
    });

    test("what could lose work is still refused: another task's branch, uncommitted or unheld detached work", () => {
        const { box, worktree, brief } = setup();
        box.git(worktree, ["switch", "-c", "scratch"]);
        expect(redispatch(box, brief).stderr).toContain(`is on scratch, not ${BRANCH}; ask what to do`);

        box.git(worktree, ["switch", "--detach", "main"]);
        writeFileSync(join(worktree, "wip.txt"), "wip\n");
        expect(redispatch(box, brief).stderr).toContain("a detached HEAD, not");
        expect(redispatch(box, brief).stderr).toContain("with uncommitted changes");

        box.git(worktree, ["add", "wip.txt"]);
        box.git(worktree, ["commit", "-m", "wip"]);
        const orphan = redispatch(box, brief);
        expect(orphan.code).toBe(1);
        expect(orphan.stderr).toContain("no branch or remote holds its commit");
        expect(box.git(worktree, ["log", "-1", "--format=%s"])).toBe("wip");
    });
});
