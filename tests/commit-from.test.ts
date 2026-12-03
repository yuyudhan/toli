// `bin/toli commit <project> --branch <new> --from <base>` (T489): the named paths' change against HEAD, committed as
// one commit on a new branch cut from <base>, with every check of a plain commit, while the shared clone stays on its
// own branch with its index and working tree untouched (docs/development.md, docs/cli.md).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitCommand } from "../src/projects/commit.ts";
import { commitFrom } from "../src/projects/commit-from.ts";
import { projectCommand } from "../src/projects/projects.ts";
import { useGitEnv } from "./commit-fixture.ts";
import { commandIn, type Sandbox, sandbox, withProject } from "./helpers.ts";
import { releaseInstall } from "./release-fixture.ts";

// Real git and gitleaks runs per commit, as in commit.test.ts.
setDefaultTimeout(180_000);
useGitEnv();

type Setup = {
    box: Sandbox;
    dir: string;
    commit: (argv: string[]) => string;
    project: (argv: string[]) => string;
    /** origin/main's sha: the base every new branch here is cut from. */
    base: string;
};

/**
 * Project `app` whose shared clone is on `work`, two commits ahead of origin/main (one of them rewrites README), with
 * a dirty sibling file (`notes.txt`, tracked on `work`) and a staged one (`staged.txt`) that are not the jawan's.
 */
function setUp(): Setup {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const dir = withProject(box, "app");
    const base = box.git(dir, ["rev-parse", "origin/main"]);
    box.git(dir, ["switch", "--quiet", "-c", "work"]);
    writeFileSync(join(dir, "notes.txt"), "notes\n");
    writeFileSync(join(dir, "staged.txt"), "staged\n");
    box.git(dir, ["add", "notes.txt", "staged.txt"]);
    box.git(dir, ["commit", "--quiet", "-m", "work: notes"]);
    writeFileSync(join(dir, "lib.txt"), "lib on work\n");
    box.git(dir, ["add", "lib.txt"]);
    box.git(dir, ["commit", "--quiet", "-m", "work: lib"]);
    writeFileSync(join(dir, "notes.txt"), "notes, half-edited by another jawan\n");
    writeFileSync(join(dir, "staged.txt"), "staged by another jawan\n");
    box.git(dir, ["add", "staged.txt"]);
    return {
        box,
        dir,
        base,
        commit: commandIn(box.root, commitCommand, { TOLI_TASK: "" }),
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

/**
 * Everything a --from commit must leave alone: the tips of `heads` (every branch by default), HEAD's branch, the shared
 * index, the status and the dirty sibling file.
 */
function checkoutState(box: Sandbox, dir: string, heads = ["refs/heads"]): string {
    return [
        box.git(dir, ["for-each-ref", ...heads]),
        box.git(dir, ["symbolic-ref", "HEAD"]),
        box.git(dir, ["ls-files", "--stage"]),
        box.git(dir, ["status", "--porcelain", "--untracked-files=all"]),
        readFileSync(join(dir, "notes.txt"), "utf8"),
    ].join("\n--\n");
}

describe("commit --branch <new> --from <base>", () => {
    test("cuts the new branch from the base with only the named paths, leaving the clone as it was", () => {
        const { box, dir, base, commit } = setUp();
        writeFileSync(join(dir, "README"), "seed\nfixed\n");
        writeFileSync(join(dir, "fix.txt"), "the fix\n");
        const others = ["refs/heads/main", "refs/heads/work"];
        const before = checkoutState(box, dir, others);
        const sha = commit([
            "app",
            "--branch",
            "wf/app-1-fix",
            "--from",
            "origin/main",
            "-m",
            "Fix the seed",
            "-m",
            "Co-authored-by: Claude <noreply@anthropic.com>",
            "--",
            "README",
            "fix.txt",
        ]);
        expect(box.git(dir, ["rev-parse", "wf/app-1-fix"])).toBe(sha);
        expect(box.git(dir, ["rev-parse", `${sha}^`])).toBe(base);
        expect(box.git(dir, ["rev-list", "--count", `${base}..${sha}`])).toBe("1");
        expect(box.git(dir, ["diff", "--name-only", base, sha]).split("\n")).toEqual(["README", "fix.txt"]);
        expect(box.git(dir, ["show", `${sha}:README`])).toBe("seed\nfixed");
        expect(box.git(dir, ["show", `${sha}:fix.txt`])).toBe("the fix");
        // The AI trailer is stripped here as on every commit.
        expect(box.git(dir, ["log", "-1", "--format=%B", sha])).toBe("Fix the seed");
        // The clone is still on `work`, its index and working tree untouched, the fix still uncommitted there.
        expect(checkoutState(box, dir, others)).toBe(before);
    });

    test("carries a deletion and only the change against HEAD, not the branch's earlier commits", () => {
        const { box, dir, base, commit } = setUp();
        box.git(dir, ["rm", "--quiet", "--cached", "staged.txt"]);
        box.git(dir, ["commit", "--quiet", "-m", "work: drop staged"]);
        writeFileSync(join(dir, "README"), "seed\nfixed\n");
        const sha = commit(["app", "--branch", "wf/app-2", "--from", "origin/main", "-m", "Fix", "--", "README"]);
        expect(box.git(dir, ["ls-tree", "--name-only", sha])).toBe("README");
        expect(box.git(dir, ["rev-parse", `${sha}^`])).toBe(base);
        writeFileSync(join(dir, "README"), "seed\nfixed\n");
        box.git(dir, ["add", "README"]);
        box.git(dir, ["commit", "--quiet", "-m", "work: readme"]);
        box.git(dir, ["rm", "--quiet", "README"]);
        const deleted = commit(["app", "--branch", "wf/app-3", "--from", "wf/app-2", "-m", "Drop", "--", "README"]);
        expect(box.git(dir, ["ls-tree", "--name-only", deleted])).toBe("");
    });

    test("the pre-commit hook sees only the commit's change against the base, not the clone's HEAD", () => {
        const { box, dir, base, commit } = setUp();
        // HEAD (`work`) differs from origin/main in notes.txt, staged.txt and lib.txt: none of them is this commit's.
        const saw = join(dir, ".git", "pre-commit-saw");
        writeFileSync(
            join(dir, ".git", "hooks", "pre-commit"),
            [
                "#!/usr/bin/env bash",
                "set -euo pipefail",
                `git diff --cached --name-only > "${saw}"`,
                `git rev-parse HEAD >> "${saw}"`,
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
                `git diff --cached --name-only >> "${saw}"`,
                "",
            ].join("\n"),
            { mode: 0o755 },
        );
        writeFileSync(join(dir, "README"), "seed\nfixed\n");
        const sha = commit(["app", "--branch", "wf/app-hook", "--from", "origin/main", "-m", "Fix", "--", "README"]);
        expect(box.git(dir, ["rev-parse", `${sha}^`])).toBe(base);
        expect(readFileSync(saw, "utf8")).toBe(`README\n${base}\nREADME\n`);
    });

    test("refuses a change that does not apply onto the base, naming both; nothing moves", () => {
        const { box, dir, commit } = setUp();
        // lib.txt exists only on `work`: its change has nothing to apply to on origin/main.
        writeFileSync(join(dir, "lib.txt"), "lib on work\nand its fix\n");
        const before = checkoutState(box, dir);
        const message = refusal(() =>
            commit(["app", "--branch", "wf/app-1", "--from", "origin/main", "-m", "Fix lib", "--", "lib.txt"]),
        );
        expect(message).toContain("does not apply onto origin/main");
        expect(message).toContain("lib.txt");
        expect(checkoutState(box, dir)).toBe(before);
    });

    test("refuses a secret (gitleaks) on this path too; nothing moves", () => {
        const { box, dir, commit } = setUp();
        // A freshly generated GitHub-token-shaped value: gitleaks' rule for it fires wherever it appears.
        const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        const generated = Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]);
        writeFileSync(join(dir, "config.txt"), ["ghp_", ...generated, "\n"].join(""));
        const before = checkoutState(box, dir);
        const message = refusal(() =>
            commit(["app", "--branch", "wf/app-1", "--from", "origin/main", "-m", "Config", "--", "config.txt"]),
        );
        expect(message).toContain("gitleaks found a secret");
        expect(checkoutState(box, dir)).toBe(before);
    });

    test("scans only what the commit changes on its base: a secret the base already holds does not refuse (T1108)", () => {
        const { box, dir, commit } = setUp();
        // Freshly generated GitHub-token-shaped values, as above.
        const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        const generated = (): string =>
            [
                "ghp_",
                ...Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]),
                "\n",
            ].join("");
        // A release branch holding a secret-shaped file the clone's checked-out `work` branch does not have.
        const release = join(box.root, "release-worktree");
        box.git(dir, ["worktree", "add", "--quiet", "-b", "release", release, "origin/main"]);
        writeFileSync(join(release, "vectors.txt"), generated());
        box.git(release, ["add", "vectors.txt"]);
        box.git(release, ["commit", "--quiet", "-m", "release: vectors"]);
        const base = box.git(dir, ["rev-parse", "release"]);
        writeFileSync(join(dir, "fix.txt"), "the fix\n");
        const sha = commit(["app", "--branch", "wf/app-rel", "--from", "release", "-m", "Fix", "--", "fix.txt"]);
        expect(box.git(dir, ["rev-parse", `${sha}^`])).toBe(base);
        expect(box.git(dir, ["diff", "--name-only", base, sha])).toBe("fix.txt");
        // A secret the commit itself adds on that base is still refused, and only it is named.
        writeFileSync(join(dir, "config.txt"), generated());
        const before = checkoutState(box, dir);
        const message = refusal(() =>
            commit(["app", "--branch", "wf/app-rel2", "--from", "release", "-m", "Config", "--", "config.txt"]),
        );
        expect(message).toContain("gitleaks found a secret");
        expect(message).toContain("config.txt:1:");
        expect(message).not.toContain("vectors.txt");
        expect(checkoutState(box, dir)).toBe(before);
    });

    test("refuses the commit-msg hook's veto and an unparsable lock file", () => {
        const { box, dir, commit } = setUp();
        writeFileSync(join(dir, "bun.lock"), "{ not a lock\n");
        expect(
            refusal(() =>
                commit(["app", "--branch", "wf/app-1", "--from", "origin/main", "-m", "Lock", "--", "bun.lock"]),
            ),
        ).toContain("the staged bun.lock does not parse");
        const hook = join(dir, ".git", "hooks", "commit-msg");
        writeFileSync(hook, "#!/bin/sh\necho 'subject must say why' >&2\nexit 1\n", { mode: 0o755 });
        writeFileSync(join(dir, "fix.txt"), "fix\n");
        expect(
            refusal(() =>
                commit(["app", "--branch", "wf/app-1", "--from", "origin/main", "-m", "Fix", "--", "fix.txt"]),
            ),
        ).toContain("subject must say why");
        expect(box.git(dir, ["for-each-ref", "refs/heads/wf"])).toBe("");
    });

    test("refuses an existing branch, an unknown base and a change the base already holds", () => {
        const { box, dir, commit } = setUp();
        writeFileSync(join(dir, "fix.txt"), "fix\n");
        const before = checkoutState(box, dir);
        const existing = refusal(() =>
            commit(["app", "--branch", "work", "--from", "origin/main", "-m", "Fix", "--", "fix.txt"]),
        );
        expect(existing).toContain('branch "work" already exists');
        expect(
            refusal(() => commit(["app", "--branch", "wf/x", "--from", "origin/nope", "-m", "Fix", "--", "fix.txt"])),
        ).toContain('--from "origin/nope" names no commit');
        expect(
            refusal(() => commit(["app", "--branch", "wf/x", "--from", "origin/main", "-m", "Fix", "--", "README"])),
        ).toContain("nothing to commit");
        expect(checkoutState(box, dir)).toBe(before);
    });

    test("cuts from a commit no branch holds, leaving the clone's HEAD and index as they were", () => {
        const { box, dir, base, commit } = setUp();
        const loose = box.git(dir, ["commit-tree", "-p", base, "-m", "loose", `${base}^{tree}`]);
        expect(box.git(dir, ["branch", "--all", "--contains", loose])).toBe("");
        writeFileSync(join(dir, "fix.txt"), "fix\n");
        const before = checkoutState(box, dir, ["refs/heads/main", "refs/heads/work"]);
        const head = box.git(dir, ["rev-parse", "HEAD"]);
        const sha = commit(["app", "--branch", "wf/app-loose", "--from", loose, "-m", "Fix", "--", "fix.txt"]);
        expect(box.git(dir, ["rev-parse", `${sha}^`])).toBe(loose);
        expect(box.git(dir, ["rev-parse", "HEAD"])).toBe(head);
        expect(checkoutState(box, dir, ["refs/heads/main", "refs/heads/work"])).toBe(before);
    });

    test("refuses when the new branch appears between the checks and the commit", () => {
        const { box, dir } = setUp();
        writeFileSync(join(dir, "fix.txt"), "fix\n");
        const message = refusal(() =>
            commitFrom(
                { dir, branch: "wf/race", from: "origin/main", paths: ["fix.txt"], message: "Fix" },
                { beforeUpdateRef: () => box.git(dir, ["branch", "wf/race", "work"]) },
            ),
        );
        expect(message).toContain('branch "wf/race" was created by someone else while committing');
        expect(box.git(dir, ["rev-parse", "wf/race"])).toBe(box.git(dir, ["rev-parse", "work"]));
    });

    test("argument and branch refusals", () => {
        const { dir, commit, project } = setUp();
        writeFileSync(join(dir, "fix.txt"), "fix\n");
        const argv = (...extra: string[]): string[] => ["app", ...extra, "-m", "Fix", "--", "fix.txt"];
        expect(refusal(() => commit(argv("--from", "origin/main")))).toContain("--from <base> needs --branch <new>");
        expect(refusal(() => commit(argv("--branch", "wf/x", "--from", "origin/main", "--merge", "main")))).toContain(
            "--from cannot carry a merge",
        );
        expect(refusal(() => commit(argv("--branch", "bad..x", "--from", "origin/main")))).toContain(
            '--branch "bad..x" is not a valid branch name',
        );
        project(["set", "app", "--mode", "pr", "--workspace", "same-branch"]);
        expect(refusal(() => commit(argv("--branch", "main", "--from", "origin/main")))).toContain(
            '"main" is app\'s default branch',
        );
    });

    test("toli's own checkout refuses --from, naming the ways it commits", () => {
        const box = sandbox();
        releaseInstall(box, "v0.1.0");
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const commit = commandIn(box.root, commitCommand, { TOLI_TASK: "" });
        expect(
            refusal(() => commit(["toli", "--branch", "wf/x", "--from", "HEAD", "-m", "Add notes", "--", "notes.txt"])),
        ).toContain("--from is for project clones");
    });
});
