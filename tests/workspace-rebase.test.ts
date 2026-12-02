// `workspace prepare T<n> --rebase-to <branch> --new-branch` (T299): a task's own commits rebuilt onto a new base on
// a fresh `-r<n>` branch, the old branch untouched, and a conflict that stops before anything changes; with
// `--drop-commits` (T1059) the fresh branch carries none of them. Run in process so coverage sees
// src/projects/workspace-rebase.ts.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceCommand } from "../src/projects/workspace-command.ts";
import { commandIn, type Sandbox, sandbox, withProject } from "./helpers.ts";

/** Project `app` on `workspace` with task T1 "Build API" started and prepared; returns its checkout. */
function prepared(workspace: string): { box: Sandbox; clone: string; checkout: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", workspace]);
    box.ok(["task", "add", "app", "Build API"]);
    box.ok(["task", "start", "T1"]);
    box.ok(["workspace", "prepare", "T1"]);
    const checkout = workspace === "worktree-per-task" ? join(box.root, "projects", ".worktrees", "app", "T1") : clone;
    return { box, clone, checkout };
}

/** Commit `files` in `dir` as one commit with `message`. */
function commit(box: Sandbox, dir: string, files: Record<string, string>, message: string): void {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    box.git(dir, ["add", ...Object.keys(files)]);
    box.git(dir, ["commit", "-m", message]);
}

/** Push a `nightly-2` branch to origin: main plus one commit of `files`, made in a separate clone. */
function pushNightly(box: Sandbox, clone: string, files: Record<string, string>): void {
    const other = join(box.root, "other");
    box.git(box.root, ["clone", "--quiet", box.git(clone, ["remote", "get-url", "origin"]), other]);
    commit(box, other, files, "nightly 2");
    box.git(other, ["push", "--quiet", "origin", "HEAD:nightly-2"]);
}

const OLD = "toli/m1/T1-build-api";

describe("workspace prepare --rebase-to --new-branch", () => {
    test("rebuilds a worktree task's commits onto the new base on -r2, leaving the old branch where it was", () => {
        const { box, clone, checkout } = prepared("worktree-per-task");
        commit(box, checkout, { "api.txt": "api\n" }, "add api");
        commit(box, checkout, { "api.txt": "api v2\n", "docs.txt": "docs\n" }, "api v2");
        const oldTip = box.git(clone, ["rev-parse", OLD]);
        pushNightly(box, clone, { "nightly.txt": "nightly\n" });
        const workspace = commandIn(box.root, workspaceCommand);

        expect(workspace(["prepare", "T1", "--rebase-to", "nightly-2", "--new-branch"]).split("\n")).toEqual([
            `worktree-per-task: ${checkout} on ${OLD}-r2 from nightly-2`,
            `rebuilt 2 commits of ${OLD} onto nightly-2; ${OLD} is untouched`,
        ]);
        expect(box.git(clone, ["rev-parse", OLD])).toBe(oldTip);
        expect(box.git(checkout, ["branch", "--show-current"])).toBe(`${OLD}-r2`);
        expect(box.git(checkout, ["status", "--porcelain"])).toBe("");
        expect(readFileSync(join(checkout, "api.txt"), "utf8")).toBe("api v2\n");
        expect(existsSync(join(checkout, "nightly.txt"))).toBe(true);
        expect(box.git(checkout, ["log", "--format=%s %an", "origin/nightly-2..HEAD"]).split("\n")).toEqual([
            `api v2 ${box.git(clone, ["log", "-1", "--format=%an", OLD])}`,
            `add api ${box.git(clone, ["log", "-1", "--format=%an", OLD])}`,
        ]);
        // The record follows the new branch and base, so commit/push --task act on it.
        expect(box.ok(["workspace", "prepare", "T1"])).toBe(
            `worktree-per-task: ${checkout} on ${OLD}-r2 from nightly-2`,
        );

        // A second rebuild goes to -r3, built from -r2's own commits, never stacking suffixes.
        commit(box, checkout, { "more.txt": "more\n" }, "more");
        const r2Tip = box.git(clone, ["rev-parse", `${OLD}-r2`]);
        box.git(join(box.root, "other"), ["push", "--quiet", "origin", "HEAD:nightly-3"]);
        expect(workspace(["prepare", "T1", "--rebase-to", "nightly-3", "--new-branch"]).split("\n")[0]).toBe(
            `worktree-per-task: ${checkout} on ${OLD}-r3 from nightly-3`,
        );
        expect(box.git(clone, ["rev-parse", `${OLD}-r2`])).toBe(r2Tip);
        expect(box.git(clone, ["rev-parse", OLD])).toBe(oldTip);
    });

    test("rebuilds a branch-per-task task in the clone", () => {
        const { box, clone } = prepared("branch-per-task");
        commit(box, clone, { "api.txt": "api\n" }, "add api");
        const oldTip = box.git(clone, ["rev-parse", OLD]);
        pushNightly(box, clone, { "nightly.txt": "nightly\n" });
        const workspace = commandIn(box.root, workspaceCommand);
        expect(workspace(["prepare", "T1", "--rebase-to", "nightly-2", "--new-branch", "--json"])).toContain(
            `"branch": "${OLD}-r2"`,
        );
        expect(box.git(clone, ["branch", "--show-current"])).toBe(`${OLD}-r2`);
        expect(box.git(clone, ["rev-parse", OLD])).toBe(oldTip);
        expect(existsSync(join(clone, "nightly.txt"))).toBe(true);
        expect(existsSync(join(clone, "api.txt"))).toBe(true);
    });

    test("a conflict stops before anything changes and names the conflicting paths", () => {
        const { box, clone, checkout } = prepared("worktree-per-task");
        commit(box, checkout, { README: "task readme\n", "api.txt": "api\n" }, "task readme");
        const oldTip = box.git(clone, ["rev-parse", OLD]);
        pushNightly(box, clone, { README: "nightly readme\n" });
        const workspace = commandIn(box.root, workspaceCommand);

        expect(() => workspace(["prepare", "T1", "--rebase-to", "nightly-2", "--new-branch"])).toThrow(
            /refusing to rebuild T1 onto nightly-2: [0-9a-f]+ task readme conflicts in README\. Nothing changed/,
        );
        expect(box.git(clone, ["rev-parse", OLD])).toBe(oldTip);
        expect(box.git(checkout, ["branch", "--show-current"])).toBe(OLD);
        expect(box.git(checkout, ["status", "--porcelain"])).toBe("");
        expect(readFileSync(join(checkout, "README"), "utf8")).toBe("task readme\n");
        expect(box.git(clone, ["branch", "--list", `${OLD}-r*`])).toBe("");
        expect(box.ok(["workspace", "prepare", "T1"])).toBe(`worktree-per-task: ${checkout} on ${OLD} from main`);
    });

    test("--drop-commits starts -r2 at the new base with none of the task's commits, and commit --task lands there", () => {
        const { box, clone, checkout } = prepared("worktree-per-task");
        commit(box, checkout, { "api.txt": "api\n" }, "add api");
        const oldTip = box.git(clone, ["rev-parse", OLD]);
        pushNightly(box, clone, { "nightly.txt": "nightly\n" });
        const workspace = commandIn(box.root, workspaceCommand);

        expect(
            workspace(["prepare", "T1", "--rebase-to", "nightly-2", "--new-branch", "--drop-commits"]).split("\n"),
        ).toEqual([
            `worktree-per-task: ${checkout} on ${OLD}-r2 from nightly-2`,
            `started ${OLD}-r2 at nightly-2 with none of ${OLD}'s commits; ${OLD} is untouched`,
        ]);
        expect(box.git(checkout, ["rev-parse", "HEAD"])).toBe(box.git(clone, ["rev-parse", "origin/nightly-2"]));
        expect(existsSync(join(checkout, "api.txt"))).toBe(false);
        expect(existsSync(join(checkout, "nightly.txt"))).toBe(true);

        writeFileSync(join(checkout, "tests.txt"), "tests\n");
        const sha = box.ok(["commit", "app", "--task", "T1", "-m", "add tests", "--", "tests.txt"]);
        expect(box.git(clone, ["rev-parse", `${OLD}-r2`])).toBe(sha);
        expect(box.git(checkout, ["log", "--format=%s", "origin/nightly-2..HEAD"])).toBe("add tests");
        expect(box.git(clone, ["rev-parse", OLD])).toBe(oldTip);
        expect(box.ok(["workspace", "prepare", "T1"])).toBe(
            `worktree-per-task: ${checkout} on ${OLD}-r2 from nightly-2`,
        );
    });

    test("refuses uncommitted work, a lone flag, mixed flags and a task without a branch of its own", () => {
        const { box, checkout } = prepared("worktree-per-task");
        commit(box, checkout, { "api.txt": "api\n" }, "add api");
        writeFileSync(join(checkout, "api.txt"), "edited\n");
        const workspace = commandIn(box.root, workspaceCommand);
        expect(() => workspace(["prepare", "T1", "--rebase-to", "main", "--new-branch"])).toThrow(
            `refusing to rebuild T1: ${checkout} has uncommitted changes`,
        );
        expect(readFileSync(join(checkout, "api.txt"), "utf8")).toBe("edited\n");
        expect(() => workspace(["prepare", "T1", "--rebase-to", "main"])).toThrow("go together");
        expect(() => workspace(["prepare", "T1", "--new-branch"])).toThrow("go together");
        expect(() => workspace(["prepare", "T1", "--drop-commits"])).toThrow("go together");
        expect(() => workspace(["prepare", "T1", "--rebase-to", "main", "--drop-commits"])).toThrow("go together");
        expect(() => workspace(["prepare", "T1", "--rebase-to", "main", "--new-branch", "--reset"])).toThrow(
            "--rebase-to goes without --reset and --same-branch",
        );
        box.ok(["task", "add", "app", "Draft docs"]);
        expect(() => workspace(["prepare", "T2", "--rebase-to", "main", "--new-branch"])).toThrow(
            "T2 has no task branch of its own to rebuild (workspace: none)",
        );
    });
});
