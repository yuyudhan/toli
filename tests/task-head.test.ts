// `push --task T<n> --head <branch>` and `pr create --task T<n> --head <branch>` act on one named branch whose history
// carries the task worktree's commits, and `pr create` never shows, edits or re-titles a pull request that is not in
// the project's repository with the head it asked for.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ForgeBox, forgeBox, invocations, pushFeature } from "./forge-box.ts";

// Each test runs real `bin/toli` commits, pushes and PRs: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

type TaskBox = ForgeBox & { wt: string; sha: string };

/** Project `app` (a GitHub origin) on worktree-per-task with task T1 holding one commit in its worktree. */
function taskBox(): TaskBox {
    const fb = forgeBox("https://github.com/acme/app.git");
    fb.box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    fb.box.ok(["task", "add", "app", "Fix camera"]);
    fb.box.ok(["workspace", "prepare", "T1"]);
    const wt = join(fb.box.root, "projects", ".worktrees", "app", "T1");
    writeFileSync(join(wt, "camera.txt"), "camera\n");
    const sha = fb.box.ok(["commit", "app", "--task", "T1", "-m", "camera", "--", "camera.txt"]);
    return { ...fb, wt, sha };
}

function pr(extra: string[]): string[] {
    return ["pr", "create", "app", "--title", "T", "--body", "B", ...extra];
}

function created(fb: ForgeBox): string[][] {
    return invocations(fb.log).filter((argv) => argv[2] === "create" || argv[2] === "edit");
}

describe("--head with --task", () => {
    test("push and pr create use the named branch, not the task's recorded one", () => {
        const fb = taskBox();
        fb.box.git(fb.wt, ["branch", "idx/camera"]);
        fb.box.ok(["push", "app", "--task", "T1", "--head", "idx/camera"], { env: fb.env });
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/idx/camera"])).toStartWith(fb.sha);
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/toli/*"])).toBe("");

        expect(fb.box.ok(pr(["--task", "T1", "--head", "idx/camera"]), { env: fb.env })).toBe(
            "https://github.com/acme/app/pull/12",
        );
        const call = created(fb)[0] ?? [];
        expect(call.slice(0, 5)).toEqual(["gh", "pr", "create", "--head", "idx/camera"]);
    });

    test("a worktree on another branch than the recorded one is told the exact flag to use", () => {
        const fb = taskBox();
        fb.box.git(fb.wt, ["switch", "-c", "idx/camera"]);
        const push = fb.box.toli(["push", "app", "--task", "T1"], { env: fb.env });
        expect(push.code).toBe(1);
        expect(push.stderr).toContain("--head idx/camera");
        const create = fb.box.toli(pr(["--task", "T1"]), { env: fb.env });
        expect(create.code).toBe(1);
        expect(create.stderr).toContain("--head idx/camera");

        fb.box.ok(["push", "app", "--task", "T1", "--head", "idx/camera"], { env: fb.env });
        expect(fb.box.ok(pr(["--task", "T1", "--head", "idx/camera"]), { env: fb.env })).toContain("/pull/12");
    });

    test("a renamed or re-cut worktree branch is what push and pr create send, with no --head", () => {
        for (const cut of ["rename", "re-cut"]) {
            const fb = taskBox();
            if (cut === "rename") fb.box.git(fb.wt, ["branch", "-m", "idx/camera"]);
            else {
                fb.box.git(fb.wt, ["switch", "-c", "idx/camera"]);
                fb.box.git(fb.wt, ["branch", "-D", "toli/m1/T1-fix-camera"]);
            }
            const push = fb.box.toli(["push", "app", "--task", "T1"], { env: fb.env });
            expect(push.code).toBe(0);
            expect(push.stderr).toContain(`T1's branch is now "idx/camera"`);
            expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/idx/camera"])).toStartWith(fb.sha);
            expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/toli/*"])).toBe("");
            expect(fb.box.ok(pr(["--task", "T1"]), { env: fb.env })).toContain("/pull/12");
            expect((created(fb)[0] ?? []).slice(0, 5)).toEqual(["gh", "pr", "create", "--head", "idx/camera"]);
        }
    });

    // T4221: a project's own branch name for the task's work, made at the worktree's HEAD (`git branch wf/<key>`) while
    // the worktree stays on the task branch, is the branch the work is on; push had sent the task branch's name.
    test("the one other branch at the worktree's HEAD is what push and pr create send, with no --head", () => {
        const fb = taskBox();
        fb.box.git(fb.wt, ["branch", "idx/camera"]);
        const push = fb.box.toli(["push", "app", "--task", "T1"], { env: fb.env });
        expect(push.code).toBe(0);
        expect(push.stderr).toContain("idx/camera");
        expect(push.stderr).toContain("--head toli/m1/T1-fix-camera");
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/idx/camera"])).toStartWith(fb.sha);
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/toli/*"])).toBe("");
        expect(fb.box.ok(pr(["--task", "T1"]), { env: fb.env })).toContain("/pull/12");
        expect((created(fb)[0] ?? []).slice(0, 5)).toEqual(["gh", "pr", "create", "--head", "idx/camera"]);
    });

    test("two other branches at the worktree's HEAD are refused, naming both; --head picks one", () => {
        const fb = taskBox();
        fb.box.git(fb.wt, ["branch", "idx/camera"]);
        fb.box.git(fb.wt, ["branch", "idx/lens"]);
        const push = fb.box.toli(["push", "app", "--task", "T1"], { env: fb.env });
        expect(push.code).toBe(1);
        expect(push.stderr).toContain("--head idx/camera");
        expect(push.stderr).toContain("--head idx/lens");
        expect(fb.box.git(fb.wt, ["ls-remote", "origin"])).not.toContain("refs/heads/idx/");
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/toli/*"])).toBe("");

        fb.box.ok(["push", "app", "--task", "T1", "--head", "toli/m1/T1-fix-camera"], { env: fb.env });
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/toli/m1/T1-fix-camera"])).toStartWith(fb.sha);
    });

    test("a branch at HEAD with none of the task's commits (the base, before any commit) is not taken", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
        fb.box.ok(["task", "add", "app", "Fix camera"]);
        fb.box.ok(["workspace", "prepare", "T1"]);
        const wt = join(fb.box.root, "projects", ".worktrees", "app", "T1");
        fb.box.git(wt, ["branch", "idx/camera"]);
        fb.box.ok(["push", "app", "--task", "T1"], { env: fb.env });
        expect(fb.box.git(wt, ["ls-remote", "origin", "refs/heads/idx/camera"])).toBe("");
        expect(fb.box.git(wt, ["ls-remote", "origin", "refs/heads/toli/m1/T1-fix-camera"])).not.toBe("");
    });

    test("a branch that does not carry the task's commits is refused, naming why", () => {
        const fb = taskBox();
        fb.box.git(fb.wt, ["branch", "elsewhere", "main"]);
        const push = fb.box.toli(["push", "app", "--task", "T1", "--head", "elsewhere"], { env: fb.env });
        expect(push.code).toBe(1);
        expect(push.stderr).toContain("--head elsewhere");
        expect(push.stderr).toContain("T1");
        expect(fb.box.git(fb.wt, ["ls-remote", "origin", "refs/heads/elsewhere"])).toBe("");

        fb.box.git(fb.wt, ["push", "origin", "elsewhere"]);
        const create = fb.box.toli(pr(["--task", "T1", "--head", "elsewhere"]), { env: fb.env });
        expect(create.code).toBe(1);
        expect(create.stderr).toContain("--head elsewhere");
        expect(create.stderr).toContain("does not carry");
        expect(created(fb)).toEqual([]);
    });

    test("push --head needs --task and is not a tag push option", () => {
        const fb = taskBox();
        const bare = fb.box.toli(["push", "app", "--head", "idx/camera"], { env: fb.env });
        expect(bare.code).toBe(1);
        expect(bare.stderr).toContain("--head needs --task");
    });
});

describe("pr create never returns a pull request that is not this repo's, from this head", () => {
    function feature(): ForgeBox {
        const fb = forgeBox("https://github.com/acme/app.git");
        pushFeature(fb);
        return fb;
    }

    const wrong = (number: number, head: string, repo = "acme/app"): string =>
        JSON.stringify([
            {
                number,
                title: "Other",
                state: "OPEN",
                isDraft: false,
                headRefName: head,
                baseRefName: "main",
                url: `https://github.com/${repo}/pull/${number}`,
            },
        ]);

    test("a URL printed for another repo is refused, not shown", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-create-out"), "https://github.com/acme/other/pull/485\n");
        const result = fb.box.toli(pr([]), { env: fb.env });
        expect(result.code).toBe(1);
        expect(result.stdout).not.toContain("485");
        expect(result.stderr).toContain("https://github.com/acme/other/pull/485");
        expect(result.stderr).toContain("github.com/acme/app");
    });

    test("a lookup that returns another branch's pull request after create is refused", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-after-create.json"), wrong(12, "other-branch"));
        const result = fb.box.toli(pr([]), { env: fb.env });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("head other-branch");
    });

    test("no open pull request with the head after create is refused", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-after-create.json"), "[]");
        const result = fb.box.toli(pr([]), { env: fb.env });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("no open pull request with head feature");
    });

    test("a lookup whose number is not the created one is refused", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-after-create.json"), wrong(13, "feature"));
        const result = fb.box.toli(pr([]), { env: fb.env });
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("/pull/13");
    });

    test("an existing pull request of another repo is never named as ours, re-titled or edited", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-open.json"), wrong(485, "feature", "acme/other"));
        for (const extra of [[], ["--update"]]) {
            const result = fb.box.toli(pr(extra), { env: fb.env });
            expect(result.code).toBe(1);
            expect(result.stderr).toContain("acme/other/pull/485");
            expect(result.stderr).toContain("not in github.com/acme/app");
        }
        expect(created(fb)).toEqual([]);
    });

    test("an existing pull request from another head is never edited", () => {
        const fb = feature();
        writeFileSync(join(fb.box.root, "gh-open.json"), wrong(485, "someone-else"));
        const result = fb.box.toli(pr(["--update"]), { env: fb.env });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("head someone-else");
        expect(created(fb)).toEqual([]);
    });

    test("pr status of the current branch refuses another repository's or another branch's pull request", () => {
        const fb = feature();
        const view = (url: string, head: string): string =>
            JSON.stringify({
                ...(JSON.parse(wrong(485, head)) as object[])[0],
                url,
                mergeable: "MERGEABLE",
                statusCheckRollup: [],
            });
        writeFileSync(join(fb.box.root, "gh-view.json"), view("https://github.com/acme/other/pull/485", "feature"));
        const otherRepo = fb.box.toli(["pr", "status", "app"], { env: fb.env });
        expect(otherRepo.code).toBe(1);
        expect(otherRepo.stderr).toContain("not in github.com/acme/app");
        writeFileSync(join(fb.box.root, "gh-view.json"), view("https://github.com/acme/app/pull/485", "elsewhere"));
        const otherHead = fb.box.toli(["pr", "status", "app"], { env: fb.env });
        expect(otherHead.code).toBe(1);
        expect(otherHead.stderr).toContain("head elsewhere");
    });
});
