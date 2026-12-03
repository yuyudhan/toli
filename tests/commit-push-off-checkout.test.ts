// `bin/toli commit <p> --branch <b>` for a local branch the checkout is not on (T1541, GitHub issue #1): the commit
// lands on refs/heads/<b> from a private index with every guard, and `push --sha <commit> --to <b>` sends it with the
// pre-push hook run and logged like any push; the shared checkout's HEAD, index and working tree never move
// (docs/projects.md "Committing on another branch").
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

// Each test runs a dozen bin/toli commands, real git and gitleaks.
setDefaultTimeout(120_000);

type Clone = { box: Sandbox; dir: string; status: string; head: string };

/**
 * Project `app` (same-branch, standing push grant) whose clone stays on `main` with other jawans' work in it (a staged
 * and an unstaged change), and a local branch `piece/x` at main that no checkout has out.
 */
function shared(): Clone {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const dir = withProject(box, "app");
    box.ok(["project", "set", "app", "--standing-push", "yes"]);
    box.git(dir, ["branch", "piece/x"]);
    writeFileSync(join(dir, "staged.txt"), "someone else's staged work\n");
    box.git(dir, ["add", "staged.txt"]);
    writeFileSync(join(dir, "README"), "someone else's unstaged edit\n");
    return { box, dir, status: box.git(dir, ["status", "--porcelain"]), head: box.git(dir, ["rev-parse", "HEAD"]) };
}

/** The checkout is exactly as `shared` left it (plus `extra` status lines): HEAD, branch, index and working tree. */
function untouched(clone: Clone, extra: string[] = []): void {
    const { box, dir } = clone;
    expect(box.git(dir, ["rev-parse", "HEAD"])).toBe(clone.head);
    expect(box.git(dir, ["branch", "--show-current"])).toBe("main");
    expect(box.git(dir, ["status", "--porcelain"]).split("\n").sort()).toEqual(
        [...clone.status.split("\n"), ...extra].sort(),
    );
}

function refused(box: Sandbox, args: string[], message: string): void {
    const result = box.toli(args);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
}

const tip = (box: Sandbox, dir: string, ref: string): string => box.git(dir, ["rev-parse", ref]);

describe("commit --branch <b> the checkout is not on", () => {
    test("lands the named paths on <b> and leaves the checkout alone", () => {
        const clone = shared();
        const { box, dir } = clone;
        writeFileSync(join(dir, "a.txt"), "a\n");
        const sha = box.ok(["commit", "app", "--branch", "piece/x", "-m", "add a", "--", "a.txt"]);
        expect(tip(box, dir, "piece/x")).toBe(sha);
        expect(tip(box, dir, `${sha}^`)).toBe(clone.head);
        expect(box.git(dir, ["show", "--name-only", "--format=", sha])).toBe("a.txt");
        expect(box.git(dir, ["show", `${sha}:a.txt`])).toBe("a");
        untouched(clone, ["?? a.txt"]);
    });

    test("from a running task in a same-branch clone, recorded there or pinned with --same-branch", () => {
        const clone = shared();
        const { box, dir } = clone;
        box.ok(["task", "add", "app", "Side branch merge"]);
        box.ok(["task", "start", "T1"]);
        writeFileSync(join(dir, "a.txt"), "a\n");
        const first = box.ok(["commit", "app", "--task", "T1", "--branch", "piece/x", "-m", "add a", "--", "a.txt"]);
        box.ok(["workspace", "prepare", "T1", "--same-branch"]);
        writeFileSync(join(dir, "b.txt"), "b\n");
        const second = box.ok(["commit", "app", "--task", "T1", "--branch", "piece/x", "-m", "add b", "--", "b.txt"]);
        expect(box.git(dir, ["rev-list", "--parents", "-n", "1", second])).toBe(`${second} ${first}`);
        expect(tip(box, dir, "piece/x")).toBe(second);
        untouched(clone, ["?? a.txt", "?? b.txt"]);
    });

    test("--merge records both parents on <b> without touching the checkout's index or its local edits", () => {
        const clone = shared();
        const { box, dir } = clone;
        // `feature` changes README, which the checkout holds an unrelated local edit of: a merge the checkout was on
        // would refuse it, but this merge result is never checked out here.
        box.git(dir, ["worktree", "add", "--quiet", "-b", "feature", join(box.root, "feature"), "main"]);
        writeFileSync(join(box.root, "feature", "README"), "feature readme\n");
        box.git(join(box.root, "feature"), ["commit", "--quiet", "-am", "feature readme"]);
        const feature = tip(box, dir, "feature");
        const before = tip(box, dir, "piece/x");
        const sha = box.ok(["commit", "app", "--branch", "piece/x", "--merge", "feature", "-m", "merge feature"]);
        expect(box.git(dir, ["rev-list", "--parents", "-n", "1", sha])).toBe(`${sha} ${before} ${feature}`);
        expect(box.git(dir, ["show", `${sha}:README`])).toBe("feature readme");
        expect(tip(box, dir, "piece/x")).toBe(sha);
        untouched(clone);
    });

    test("keeps every guard: secrets, lock files, reverts and the commit-msg hook", () => {
        const clone = shared();
        const { box, dir } = clone;
        writeFileSync(join(dir, "f.txt"), "the first version\n");
        box.ok(["commit", "app", "--branch", "piece/x", "-m", "f one", "--", "f.txt"]);
        writeFileSync(join(dir, "f.txt"), "the second version\n");
        box.ok(["commit", "app", "--branch", "piece/x", "-m", "f two", "--", "f.txt"]);
        const refs = box.git(dir, ["for-each-ref", "refs/heads"]);

        // The checkout's f.txt is stale (the first version): landing it on piece/x would undo "f two".
        writeFileSync(join(dir, "f.txt"), "the first version\n");
        refused(box, ["commit", "app", "--branch", "piece/x", "-m", "f back", "--", "f.txt"], "would revert f.txt");
        const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        const random = Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]).join("");
        writeFileSync(join(dir, "config.txt"), `token = "${["ghp", random].join("_")}"\n`);
        refused(
            box,
            ["commit", "app", "--branch", "piece/x", "-m", "c", "--", "config.txt"],
            "gitleaks found a secret",
        );
        writeFileSync(join(dir, "bun.lock"), "{ not a lock\n");
        refused(box, ["commit", "app", "--branch", "piece/x", "-m", "l", "--", "bun.lock"], "bun.lock does not parse");
        writeFileSync(join(dir, ".git", "hooks", "commit-msg"), "#!/bin/sh\necho no >&2\nexit 1\n", { mode: 0o755 });
        writeFileSync(join(dir, "b.txt"), "b\n");
        refused(box, ["commit", "app", "--branch", "piece/x", "-m", "b", "--", "b.txt"], "the commit-msg hook");
        expect(box.git(dir, ["for-each-ref", "refs/heads"])).toBe(refs);
    });

    test("refuses a branch that does not exist, one another worktree has out, and a pr project's default branch", () => {
        const clone = shared();
        const { box, dir } = clone;
        writeFileSync(join(dir, "a.txt"), "a\n");
        refused(
            box,
            ["commit", "app", "--branch", "piece/none", "-m", "a", "--", "a.txt"],
            '--branch "piece/none" is not a local branch',
        );
        const other = join(box.root, "other");
        box.git(dir, ["worktree", "add", "--quiet", other, "piece/x"]);
        refused(
            box,
            ["commit", "app", "--branch", "piece/x", "-m", "a", "--", "a.txt"],
            `--branch "piece/x" is checked out in ${realpathSync(other)}`,
        );
        box.git(dir, ["switch", "--quiet", "-c", "piece/y"]);
        box.ok(["project", "set", "app", "--mode", "pr"]);
        refused(
            box,
            ["commit", "app", "--branch", "main", "-m", "a", "--", "a.txt"],
            '"main" is app\'s default branch',
        );
        expect(tip(box, dir, "main")).toBe(clone.head);
    });
});

describe("push --sha <commit> --to <b> after an off-checkout commit", () => {
    test("sends <b>'s new tip with the pre-push hook run, logs it, and leaves the checkout alone", () => {
        const clone = shared();
        const { box, dir } = clone;
        writeFileSync(join(dir, "a.txt"), "pushed a\n");
        const sha = box.ok(["commit", "app", "--branch", "piece/x", "-m", "add a", "--", "a.txt"]);
        const seen = join(box.root, "hook-saw");
        writeFileSync(join(dir, ".git", "hooks", "pre-push"), `#!/bin/sh\ncat > ${seen}\n`, { mode: 0o755 });
        // `--branch` keeps meaning "the checkout must be on it" (the release catch-up's push lines rely on it).
        refused(box, ["push", "app", "--branch", "piece/x"], "is on main, not piece/x; not pushed");
        const pushed = box.ok(["push", "app", "--sha", sha, "--to", "piece/x"]);
        expect(box.git(dir, ["ls-remote", "origin", "refs/heads/piece/x"])).toStartWith(sha);
        // git hands the hook `<local ref> <local sha> <remote ref> <remote sha>`; the local side is the named commit.
        expect(readFileSync(seen, "utf8")).toStartWith(`${sha} ${sha} refs/heads/piece/x `);
        expect(pushed).toContain(`app piece/x (new)..${sha.slice(0, 9)}`);
        const log = JSON.parse(box.ok(["push-log", "list", "--json"])) as { branch: string; new: string }[];
        expect(log.map((entry) => [entry.branch, entry.new])).toEqual([["piece/x", sha]]);
        untouched(clone, ["?? a.txt"]);
    });

    test("a failing pre-push hook or a gate with no sealed pass on the pushed tree pushes and logs nothing", () => {
        const clone = shared();
        const { box, dir } = clone;
        writeFileSync(join(dir, "a.txt"), "a\n");
        const sha = box.ok(["commit", "app", "--branch", "piece/x", "-m", "add a", "--", "a.txt"]);
        refused(
            box,
            ["push", "app", "--sha", sha, "--to", "piece/x", "--gate", "true"],
            `bin/toli gate run app --recipe "true"`,
        );
        writeFileSync(join(dir, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        refused(box, ["push", "app", "--sha", sha, "--to", "piece/x"], "failed");
        expect(box.git(dir, ["ls-remote", "origin", "refs/heads/piece/x"])).toBe("");
        expect(JSON.parse(box.ok(["push-log", "list", "--json"]))).toEqual([]);
        untouched(clone, ["?? a.txt"]);
    });
});
