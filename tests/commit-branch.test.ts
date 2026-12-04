// `bin/toli commit --branch <b>`, task branches and declared release-branch patterns: the branches a commit is
// accepted on besides the project's working branch, and the ones still refused (docs/projects.md "Committing").
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitCommand, safeCommit } from "../src/projects/commit.ts";
import { projectCommand } from "../src/projects/projects.ts";
import { commandIn, type Sandbox, sandbox, withProject } from "./helpers.ts";
import { releaseInstall } from "./release-fixture.ts";

type Setup = {
    box: Sandbox;
    dir: string;
    commit: (argv: string[]) => string;
    project: (argv: string[]) => string;
};

/** A sandbox with project `app` cloned; commits run in process as task `task` (TOLI_TASK, empty for none). */
function setUp(task = ""): Setup {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const dir = withProject(box, "app");
    return {
        box,
        dir,
        commit: commandIn(box.root, commitCommand, { TOLI_TASK: task }),
        project: commandIn(box.root, projectCommand),
    };
}

/** The message `fn` throws; fails the test when it does not throw. */
function refusal(fn: () => unknown): string {
    try {
        fn();
    } catch (error) {
        return (error as Error).message;
    }
    throw new Error("expected a refusal, but the commit went through");
}

const tip = (box: Sandbox, dir: string, ref = "HEAD"): string => box.git(dir, ["rev-parse", ref]);

/** Write `file` in `dir` and return every branch tip, to show a refusal moved nothing. */
function edit(box: Sandbox, dir: string, file: string): string {
    writeFileSync(join(dir, file), `${file}\n`);
    return box.git(dir, ["for-each-ref", "refs/heads"]);
}

/** A random GitHub token shape, generated per run, that gitleaks' github-pat rule matches on its own. */
function token(): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    return `ghp_${Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]).join("")}`;
}

/**
 * Branch `piece/vectors` holding samples.txt (a secret-shaped line already committed there), with the clone back
 * on main, which lacks that file: the setup where only the new commit's own changes may be scanned.
 */
function branchWithSecret(box: Sandbox, dir: string): void {
    box.git(dir, ["switch", "--quiet", "-c", "piece/vectors"]);
    writeFileSync(join(dir, "samples.txt"), `key = ${token()}\n`);
    box.git(dir, ["add", "samples.txt"]);
    box.git(dir, ["commit", "--quiet", "--no-verify", "-m", "sample key"]);
    box.git(dir, ["switch", "--quiet", "main"]);
}

describe("commit --branch <b>", () => {
    test("commits on the named branch the clone is on, past a fixed working branch", () => {
        const { box, dir, commit, project } = setUp();
        box.git(dir, ["branch", "develop"]);
        project(["set", "app", "--branch", "develop"]);
        box.git(dir, ["switch", "-c", "piece/login"]);
        const develop = tip(box, dir, "develop");
        edit(box, dir, "a.txt");
        const sha = commit(["app", "--branch", "piece/login", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "piece/login")).toBe(sha);
        expect(tip(box, dir, "develop")).toBe(develop);
    });

    test("commits on the named branch under a per-task strategy without --task", () => {
        const { box, dir, commit, project } = setUp();
        project(["set", "app", "--workspace", "branch-per-task"]);
        box.git(dir, ["switch", "-c", "piece/login"]);
        edit(box, dir, "a.txt");
        const sha = commit(["app", "--branch", "piece/login", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "piece/login")).toBe(sha);
    });

    test("--merge lands on the named branch too", () => {
        const { box, dir, commit, project } = setUp();
        box.git(dir, ["branch", "develop"]);
        project(["set", "app", "--branch", "develop"]);
        box.git(dir, ["switch", "-c", "feature"]);
        edit(box, dir, "f.txt");
        box.git(dir, ["add", "f.txt"]);
        box.git(dir, ["commit", "-m", "feature"]);
        const feature = tip(box, dir);
        box.git(dir, ["switch", "-c", "release/1.2", "main"]);
        const before = tip(box, dir);
        const sha = commit(["app", "--branch", "release/1.2", "--merge", "feature", "-m", "merge feature"]);
        expect(tip(box, dir, "release/1.2")).toBe(sha);
        expect(box.git(dir, ["rev-list", "--parents", "-n", "1", sha])).toBe(`${sha} ${before} ${feature}`);
    });

    test("the default branch is accepted under the commit mode", () => {
        const { box, dir, commit, project } = setUp();
        box.git(dir, ["branch", "develop"]);
        project(["set", "app", "--branch", "develop"]);
        box.git(dir, ["switch", "main"]);
        edit(box, dir, "a.txt");
        const sha = commit(["app", "--branch", "main", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "main")).toBe(sha);
    });

    test("refuses a branch the clone is not on that is no local branch, saying how to create it", () => {
        const { box, dir, commit } = setUp();
        box.git(dir, ["switch", "-c", "piece/other"]);
        const refs = edit(box, dir, "a.txt");
        const message = refusal(() => commit(["app", "--branch", "piece/login", "-m", "add a", "--", "a.txt"]));
        expect(message).toContain('--branch "piece/login" is not a local branch');
        expect(message).toContain(`git -C ${dir} branch piece/login <start>`);
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });

    test("a detached HEAD is refused without the flag; --branch commits onto the branch, HEAD staying put", () => {
        const { box, dir, commit } = setUp();
        box.git(dir, ["switch", "--detach"]);
        const refs = edit(box, dir, "a.txt");
        const head = tip(box, dir);
        const bare = refusal(() => commit(["app", "-m", "add a", "--", "a.txt"]));
        expect(bare).toContain("is on a detached HEAD");
        expect(bare).toContain("then pass --branch <b>");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
        const sha = commit(["app", "--branch", "main", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "main")).toBe(sha);
        expect(tip(box, dir, `${sha}^`)).toBe(head);
        expect(tip(box, dir)).toBe(head);
        expect(box.git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    });

    test("refuses the default branch when the project delivers through pull requests", () => {
        const { box, dir, commit, project } = setUp();
        project(["set", "app", "--mode", "pr", "--workspace", "same-branch"]);
        const refs = edit(box, dir, "a.txt");
        const message = refusal(() => commit(["app", "--branch", "main", "-m", "add a", "--", "a.txt"]));
        expect(message).toContain('"main" is app\'s default branch');
        expect(message).toContain("mode=pr");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });

    test("refuses an invalid branch name", () => {
        const { box, dir, commit } = setUp();
        edit(box, dir, "a.txt");
        expect(refusal(() => commit(["app", "--branch", "bad..name", "-m", "add a", "--", "a.txt"]))).toContain(
            '--branch "bad..name" is not a valid branch name',
        );
    });

    test("refuses when the branch moves between the check and the commit", () => {
        const { box, dir } = setUp();
        box.git(dir, ["switch", "-c", "piece/other"]);
        edit(box, dir, "a.txt");
        const head = tip(box, dir);
        expect(
            refusal(() =>
                safeCommit({ dir, paths: ["a.txt"], message: "add a", branch: "piece/login", allowRevert: [] }),
            ),
        ).toContain('is on "piece/other", but the commit was for "piece/login"');
        expect(tip(box, dir)).toBe(head);
    });

    test("off the checkout, the secrets scan covers only this commit, not what <b> holds and HEAD lacks", () => {
        const { box, dir, commit } = setUp();
        branchWithSecret(box, dir);
        const head = tip(box, dir);
        edit(box, dir, "a.txt");
        const sha = commit(["app", "--branch", "piece/vectors", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "piece/vectors")).toBe(sha);
        expect(tip(box, dir)).toBe(head);
    });

    test("off the checkout, a secret the commit itself adds is still refused", () => {
        const { box, dir, commit } = setUp();
        branchWithSecret(box, dir);
        writeFileSync(join(dir, "config.txt"), `token = ${token()}\n`);
        const refs = box.git(dir, ["for-each-ref", "refs/heads"]);
        const message = refusal(() =>
            commit(["app", "--branch", "piece/vectors", "-m", "add config", "--", "config.txt"]),
        );
        expect(message).toContain("gitleaks found a secret");
        expect(message).toContain("config.txt:1:");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });
});

describe("branches accepted without the flag", () => {
    test("the running task's branch, by the project's pattern or toli/<id>-*", () => {
        const { box, dir, commit, project } = setUp("T7");
        box.git(dir, ["branch", "develop"]);
        project(["set", "app", "--branch", "develop", "--workspace", "branch-per-task"]);
        box.git(dir, ["switch", "-c", "toli/m2/T7-login-page"]);
        edit(box, dir, "a.txt");
        expect(commit(["app", "-m", "add a", "--", "a.txt"])).toBe(tip(box, dir, "toli/m2/T7-login-page"));
        box.git(dir, ["switch", "-c", "toli/T7-login-page"]);
        edit(box, dir, "b.txt");
        expect(commit(["app", "-m", "add b", "--", "b.txt"])).toBe(tip(box, dir, "toli/T7-login-page"));
    });

    test("another task's branch is still refused, naming --branch", () => {
        const { box, dir, commit, project } = setUp("T7");
        project(["set", "app", "--workspace", "branch-per-task"]);
        box.git(dir, ["switch", "-c", "toli/m2/T8-other"]);
        const refs = edit(box, dir, "a.txt");
        const message = refusal(() => commit(["app", "-m", "add a", "--", "a.txt"]));
        expect(message).toContain("pass --task <T-id>");
        expect(message).toContain("--branch toli/m2/T8-other");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });

    test("a branch matching the project's declared release-branch patterns", () => {
        const { box, dir, commit, project } = setUp();
        box.git(dir, ["branch", "develop"]);
        expect(project(["set", "app", "--branch", "develop", "--release-branches", "release/*,hotfix-*"])).toContain(
            "release-branches=release/*,hotfix-*",
        );
        box.git(dir, ["switch", "-c", "release/1.2"]);
        edit(box, dir, "a.txt");
        expect(commit(["app", "-m", "add a", "--", "a.txt"])).toBe(tip(box, dir, "release/1.2"));
        box.git(dir, ["switch", "-c", "hotfix-3"]);
        edit(box, dir, "b.txt");
        expect(commit(["app", "-m", "add b", "--", "b.txt"])).toBe(tip(box, dir, "hotfix-3"));

        box.git(dir, ["switch", "-c", "feature/x"]);
        const refs = edit(box, dir, "c.txt");
        const message = refusal(() => commit(["app", "-m", "add c", "--", "c.txt"]));
        expect(message).toContain('is on "feature/x", but its working branch is "develop"');
        expect(message).toContain("pass --branch feature/x");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);

        project(["set", "app", "--release-branches", "none"]);
        box.git(dir, ["switch", "release/1.2"]);
        edit(box, dir, "d.txt");
        expect(refusal(() => commit(["app", "-m", "add d", "--", "d.txt"]))).toContain("pass --branch release/1.2");
    });

    test("a release pattern matching the default branch is still refused under pull requests", () => {
        const { box, dir, commit, project } = setUp();
        project(["set", "app", "--mode", "pr", "--workspace", "same-branch", "--release-branches", "*"]);
        const refs = edit(box, dir, "a.txt");
        expect(refusal(() => commit(["app", "-m", "add a", "--", "a.txt"]))).toContain(
            '"main" is app\'s default branch',
        );
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });

    test("project set validates --release-branches and lists them", () => {
        const { project } = setUp();
        expect(() => project(["set", "app", "--release-branches", "release/*,bad..x"])).toThrow(
            '--release-branches pattern "bad..x" is not a valid branch name pattern',
        );
        expect(() => project(["set", "app", "--release-branches", ","])).toThrow("--release-branches needs");
        project(["set", "app", "--release-branches", "release/*"]);
        expect(JSON.parse(project(["list", "--json"]))[0].releaseBranches).toEqual(["release/*"]);
        project(["set", "app", "--release-branches", "none"]);
        expect(JSON.parse(project(["list", "--json"]))[0].releaseBranches).toBeNull();
    });
});

describe("commit toli --branch on toli's own checkout", () => {
    function install(): { box: Sandbox; commit: (argv: string[]) => string } {
        const box = sandbox();
        releaseInstall(box, "v0.1.0");
        box.git(box.root, ["switch", "--quiet", "-c", "develop"]);
        box.git(box.root, ["switch", "--quiet", "-c", "piece/docs"]);
        return { box, commit: commandIn(box.root, commitCommand, { TOLI_TASK: "" }) };
    }

    test("off develop it is refused, naming --branch, and accepted with it", () => {
        const { box, commit } = install();
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const develop = tip(box, box.root, "develop");
        expect(refusal(() => commit(["toli", "-m", "Add notes", "--", "notes.txt"]))).toContain(
            "pass --branch piece/docs",
        );
        const sha = commit(["toli", "--branch", "piece/docs", "-m", "Add notes", "--", "notes.txt"]);
        expect(tip(box, box.root, "piece/docs")).toBe(sha);
        expect(tip(box, box.root, "develop")).toBe(develop);
    });

    test("main is refused even with the flag, and --patch-out takes no --branch", () => {
        const { box, commit } = install();
        box.git(box.root, ["switch", "--quiet", "-C", "main"]);
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        expect(refusal(() => commit(["toli", "--branch", "main", "-m", "Add notes", "--", "notes.txt"]))).toContain(
            "toli's main moves only at a release",
        );
        expect(
            refusal(() =>
                commit(["toli", "--branch", "main", "--patch-out", "x.patch", "-m", "Add notes", "--", "notes.txt"]),
            ),
        ).toContain("--patch-out builds on HEAD: drop --branch");
    });
});
