import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { commitFrom } from "../src/projects/commit-from.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";
import { tempDir } from "./helpers.ts";

useGitEnv();

/** Install an executable `name` hook (`body` is bash) under `hooksDir`, relative to the repo. */
function installHook(dir: string, hooksDir: string, name: string, body: string): void {
    const hooks = join(dir, hooksDir);
    mkdirSync(hooks, { recursive: true });
    const file = join(hooks, name);
    writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(file, 0o755);
}

function commitMsgHook(dir: string, hooksDir: string, body: string): void {
    installHook(dir, hooksDir, "commit-msg", body);
}

/** Like a project's format check: every tracked file with a trailing space fails it, read from the working tree. */
const FORMAT_CHECK = [
    'git diff --cached --name-only > "$(git rev-parse --git-common-dir)/pre-commit-saw"',
    "bad=$(git ls-files -z | xargs -0 grep -l ' $' || true)",
    'if [[ -n "$bad" ]]; then echo "pre-commit: not formatted: $bad" >&2; exit 1; fi',
].join("\n");

describe("bin/toli commit runs the project's commit-msg hook", () => {
    test("on the private index: a rejection refuses the commit with the hook's output", () => {
        const dir = repo({ "guard.txt": "limit 1\n", "b.txt": "b\n" });
        // Like a client project's guard hook: a change to guard.txt needs a Quality-change: line. It reads the staged set,
        // so it must see toli's private index (only the named path), not the shared one.
        commitMsgHook(
            dir,
            ".git/hooks",
            [
                'git diff --cached --name-only > "$(git rev-parse --git-common-dir)/hook-saw"',
                'if git diff --cached --name-only | grep -qx guard.txt && ! grep -q "^Quality-change:" "$1"; then',
                '    echo "commit-msg: guard.txt changed; add a Quality-change: line" >&2',
                "    exit 1",
                "fi",
            ].join("\n"),
        );
        writeFileSync(join(dir, "b.txt"), "b staged by someone else\n");
        git(dir, ["add", "b.txt"]);
        writeFileSync(join(dir, "guard.txt"), "limit 2\n");
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: ["guard.txt"], message: "Raise the limit" })).toThrow(
            "guard.txt changed; add a Quality-change: line",
        );
        expect(head(dir)).toBe(before);
        expect(git(dir, ["show", "HEAD:guard.txt"])).toBe("limit 1");
        const committed = safeCommit({
            dir,
            paths: ["guard.txt"],
            message: "Raise the limit\n\nQuality-change: limit 1 -> 2 for the new load",
        });
        expect(head(dir)).toBe(committed.sha);
        expect(git(dir, ["show", "HEAD:guard.txt"])).toBe("limit 2");
        expect(readFileSync(join(dir, ".git", "hook-saw"), "utf8")).toBe("guard.txt\n");
    });

    test("commits the message as the hook edited it", () => {
        const dir = repo();
        commitMsgHook(dir, ".git/hooks", 'printf "\\nTicket: T1\\n" >> "$1"');
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        const committed = safeCommit({ dir, paths: ["README.md"], message: "Change the readme" });
        expect(git(dir, ["log", "-1", "--format=%B", committed.sha])).toBe("Change the readme\n\nTicket: T1");
    });

    test("finds the hook through core.hooksPath", () => {
        const dir = repo();
        commitMsgHook(dir, ".githooks", 'echo "commit-msg: rejected by .githooks" >&2; exit 1');
        git(dir, ["config", "core.hooksPath", ".githooks"]);
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: ["README.md"], message: "Change the readme" })).toThrow(
            "rejected by .githooks",
        );
        expect(head(dir)).toBe(before);
    });
});

describe("bin/toli commit runs the project's pre-commit hook", () => {
    test("a failing check refuses the commit with the hook's output", () => {
        const dir = repo();
        installHook(dir, ".git/hooks", "pre-commit", FORMAT_CHECK);
        writeFileSync(join(dir, "README.md"), "# app changed \n");
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: ["README.md"], message: "Change the readme" })).toThrow(
            "pre-commit: not formatted: README.md",
        );
        expect(head(dir)).toBe(before);
        expect(git(dir, ["show", "HEAD:README.md"])).toBe("# app");
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        const committed = safeCommit({ dir, paths: ["README.md"], message: "Change the readme" });
        expect(head(dir)).toBe(committed.sha);
    });

    test("the hook runs in a working tree, not inside its git directory (pre-commit.com's root check passes)", () => {
        const dir = repo();
        // pre-commit.com's get_root: refuses unless the toplevel is non-empty and git says it is outside the git dir.
        installHook(
            dir,
            ".git/hooks",
            "pre-commit",
            [
                "top=$(git rev-parse --show-toplevel); inside=$(git rev-parse --is-inside-git-dir)",
                'if [[ -z "$top" || "$inside" != false ]]; then echo "git toplevel unexpectedly empty!" >&2; exit 1; fi',
            ].join("\n"),
        );
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        // Git compares the cwd's real path with GIT_DIR as given, so under a symlinked temp folder (macOS: /var is
        // /private/var) a tree inside its git dir is never seen as inside it; the scratch folder must be a real path.
        const previous = process.env.TMPDIR;
        process.env.TMPDIR = realpathSync(tmpdir());
        try {
            const committed = safeCommit({ dir, paths: ["README.md"], message: "Change the readme" });
            expect(head(dir)).toBe(committed.sha);
        } finally {
            if (previous === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = previous;
        }
    });

    test("checks exactly the commit: other jawans' staged and unstaged files do not fail it", () => {
        const dir = repo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
        installHook(dir, ".git/hooks", "pre-commit", FORMAT_CHECK);
        writeFileSync(join(dir, "a.txt"), "a staged by someone else \n");
        git(dir, ["add", "a.txt"]);
        writeFileSync(join(dir, "c.txt"), "c half-edited by someone else \n");
        writeFileSync(join(dir, "b.txt"), "b changed\n");
        const committed = safeCommit({ dir, paths: ["b.txt"], message: "Change b" });
        expect(head(dir)).toBe(committed.sha);
        expect(readFileSync(join(dir, ".git", "pre-commit-saw"), "utf8")).toBe("b.txt\n");
        expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a staged by someone else \n");
        expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("c half-edited by someone else \n");
    });

    test("a hook that unsets GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE still sees a repository and only the commit", () => {
        const dir = repo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
        installHook(
            dir,
            ".git/hooks",
            "pre-commit",
            [
                'cd "$(git rev-parse --show-toplevel)"',
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
                'git diff --cached --name-only > "$(git rev-parse --git-common-dir)/pre-commit-saw"',
                'git status --porcelain >> "$(git rev-parse --git-common-dir)/pre-commit-saw"',
                'git rev-parse --abbrev-ref HEAD >> "$(git rev-parse --git-common-dir)/pre-commit-saw"',
            ].join("\n"),
        );
        writeFileSync(join(dir, "a.txt"), "a staged by someone else\n");
        git(dir, ["add", "a.txt"]);
        writeFileSync(join(dir, "c.txt"), "c half-edited by someone else\n");
        writeFileSync(join(dir, "b.txt"), "b changed\n");
        const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const committed = safeCommit({ dir, paths: ["b.txt"], message: "Change b" });
        expect(head(dir)).toBe(committed.sha);
        expect(readFileSync(join(dir, ".git", "pre-commit-saw"), "utf8")).toBe(`b.txt\nM  b.txt\n${branch}\n`);
        expect(git(dir, ["diff", "--cached", "--name-only"])).toBe("a.txt");
        expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("c half-edited by someone else\n");
    });

    test("--branch <b> the checkout is not on: the hook sees the commit against <b>'s tip, on <b>", () => {
        const dir = repo({ "a.txt": "a\n", "b.txt": "b\n" });
        git(dir, ["branch", "other"]);
        const other = git(dir, ["rev-parse", "other"]);
        // The checkout's HEAD (main) moves past <b>: a.txt differs between the two.
        writeFileSync(join(dir, "a.txt"), "a on main\n");
        git(dir, ["commit", "--quiet", "-am", "main: a"]);
        installHook(
            dir,
            ".git/hooks",
            "pre-commit",
            [
                'saw="$(git rev-parse --git-common-dir)/pre-commit-saw"',
                'git diff --cached --name-only > "$saw"',
                'git rev-parse --abbrev-ref HEAD >> "$saw"',
            ].join("\n"),
        );
        writeFileSync(join(dir, "b.txt"), "b changed\n");
        const committed = safeCommit({ dir, onto: "other", paths: ["b.txt"], message: "Change b" });
        expect(committed.parent).toBe(other);
        expect(git(dir, ["rev-parse", "other"])).toBe(committed.sha);
        expect(readFileSync(join(dir, ".git", "pre-commit-saw"), "utf8")).toBe("b.txt\nother\n");
    });

    test("refuses a hook that changes the files being committed, leaving the working tree as it was", () => {
        const dir = repo();
        installHook(dir, ".git/hooks", "pre-commit", "printf '# formatted\\n' > README.md\ngit add README.md");
        writeFileSync(join(dir, "README.md"), "#   app changed\n");
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: ["README.md"], message: "Change the readme" })).toThrow(
            "the pre-commit hook .git/hooks/pre-commit changed README.md",
        );
        expect(head(dir)).toBe(before);
        expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("#   app changed\n");
    });

    test("runs the committed hook through core.hooksPath, with the clone's ignored tools at hand", () => {
        const dir = repo({ ".gitignore": "node_modules/\n", "README.md": "# app\n" });
        installHook(dir, ".githooks", "pre-commit", "node_modules/.bin/check");
        git(dir, ["config", "core.hooksPath", ".githooks"]);
        git(dir, ["add", ".githooks"]);
        git(dir, ["commit", "--quiet", "--no-verify", "-m", "hooks"]);
        installHook(dir, "node_modules/.bin", "check", 'echo "pre-commit: check rejects this tree" >&2; exit 1');
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        expect(() => safeCommit({ dir, paths: ["README.md"], message: "Change the readme" })).toThrow(
            "check rejects this tree",
        );
        installHook(dir, "node_modules/.bin", "check", "exit 0");
        // Someone else's half-edited hook in the working tree is not what this commit runs.
        installHook(dir, ".githooks", "pre-commit", "exit 1");
        const committed = safeCommit({ dir, paths: ["README.md"], message: "Change the readme" });
        expect(head(dir)).toBe(committed.sha);
    });

    test("the clone's ignored tools at any depth are at hand (a nested package's node_modules)", () => {
        const dir = repo({ ".gitignore": "node_modules/\n" });
        mkdirSync(join(dir, "apps/x"), { recursive: true });
        writeFileSync(join(dir, "apps/x/index.js"), "x\n");
        git(dir, ["add", "apps/x/index.js"]);
        git(dir, ["commit", "--quiet", "-m", "x"]);
        installHook(dir, ".git/hooks", "pre-commit", "apps/x/node_modules/.bin/check");
        installHook(dir, "apps/x/node_modules/.bin", "check", 'echo "pre-commit: nested check ran" >&2; exit 0');
        writeFileSync(join(dir, "apps/x/index.js"), "x changed\n");
        const committed = safeCommit({ dir, paths: ["apps/x/index.js"], message: "Change x" });
        expect(head(dir)).toBe(committed.sha);
        installHook(dir, "apps/x/node_modules/.bin", "check", 'echo "pre-commit: nested check rejects" >&2; exit 1');
        writeFileSync(join(dir, "apps/x/index.js"), "x changed again\n");
        expect(() => safeCommit({ dir, paths: ["apps/x/index.js"], message: "Change x again" })).toThrow(
            "nested check rejects",
        );
        expect(head(dir)).toBe(committed.sha);
    });

    test("a linked worktree with no node_modules of its own gets the main checkout's", () => {
        const dir = repo({ ".gitignore": "node_modules/\ntarget/\n" });
        mkdirSync(join(dir, "apps/x"), { recursive: true });
        writeFileSync(join(dir, "apps/x/index.js"), "x\n");
        git(dir, ["add", "apps/x/index.js"]);
        git(dir, ["commit", "--quiet", "-m", "x"]);
        installHook(dir, ".git/hooks", "pre-commit", "apps/x/node_modules/.bin/check\ntest ! -e target/artifact");
        installHook(dir, "apps/x/node_modules/.bin", "check", 'echo "pre-commit: check ran" >&2; exit 0');
        // Build output is not a dependency: only node_modules comes across.
        mkdirSync(join(dir, "target"));
        writeFileSync(join(dir, "target/artifact"), "built\n");
        const tree = tempDir("task");
        git(dir, ["worktree", "add", "--quiet", "-b", "task", tree]);
        writeFileSync(join(tree, "apps/x/index.js"), "x changed\n");
        const committed = safeCommit({ dir: tree, paths: ["apps/x/index.js"], message: "Change x" });
        expect(git(tree, ["rev-parse", "HEAD"])).toBe(committed.sha);
        expect(existsSync(join(tree, "apps/x/node_modules"))).toBe(false);
        // A hook that needs a tool nobody installed still fails.
        installHook(dir, ".git/hooks", "pre-commit", "apps/x/node_modules/.bin/absent");
        writeFileSync(join(tree, "apps/x/index.js"), "x changed again\n");
        expect(() => safeCommit({ dir: tree, paths: ["apps/x/index.js"], message: "Change x again" })).toThrow(
            "pre-commit hook",
        );
    });

    test("linked ignored entries are never untracked in the hook's tree, whatever the gitignore style", () => {
        // `node_modules/` matches directories only, so the link to the clone's node_modules does not match it.
        const dir = repo({ ".gitignore": "node_modules/\n", "README.md": "# app\n" });
        mkdirSync(join(dir, "apps/x"), { recursive: true });
        writeFileSync(join(dir, "apps/x/index.js"), "x\n");
        git(dir, ["add", "apps/x/index.js"]);
        git(dir, ["commit", "--quiet", "-m", "x"]);
        installHook(
            dir,
            ".git/hooks",
            "pre-commit",
            [
                "untracked=$(git ls-files --others --exclude-standard; env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git ls-files --others --exclude-standard)",
                'if [[ -n "$untracked" ]]; then echo "pre-commit: untracked: $untracked" >&2; exit 1; fi',
            ].join("\n"),
        );
        installHook(dir, "node_modules/.bin", "check", "exit 0");
        installHook(dir, "apps/x/node_modules/.bin", "check", "exit 0");
        writeFileSync(join(dir, "README.md"), "# app changed\n");
        const committed = safeCommit({ dir, paths: ["README.md"], message: "Change the readme" });
        expect(head(dir)).toBe(committed.sha);
    });
});

// T1285: a --from commit is built on <base>, not on the checkout's HEAD; a hook that reads a file or diffs against HEAD
// must judge that commit, not the checkout's branch and working tree.
describe("bin/toli commit --branch <new> --from <base> runs the hooks on the new commit's tree", () => {
    test("pre-commit and commit-msg read the commit's files and diff against <base>, not the checkout", () => {
        const dir = repo({ "floors.toml": "floor a\n", "README.md": "# app\n" });
        const base = head(dir);
        git(dir, ["switch", "--quiet", "-c", "work"]);
        writeFileSync(join(dir, "floors.toml"), "floor a\nfloor w\n");
        git(dir, ["commit", "--quiet", "--all", "-m", "work: floor w"]);
        // Like a coverage guard: each hook records what it reads at the top level, and what changed against HEAD.
        for (const name of ["pre-commit", "commit-msg"])
            installHook(
                dir,
                ".git/hooks",
                name,
                [
                    'cd "$(git rev-parse --show-toplevel)"',
                    `saw="$(git rev-parse --path-format=absolute --git-common-dir)/${name}-saw"`,
                    'cat floors.toml > "$saw"',
                    'git diff --cached --name-only HEAD >> "$saw"',
                ].join("\n"),
            );
        writeFileSync(join(dir, "floors.toml"), "floor a\nfloor w\nhalf-edited by another jawan\n");
        writeFileSync(join(dir, "README.md"), "# app fixed\n");
        const work = head(dir);
        const committed = commitFrom({ dir, branch: "wf/fix", from: "main", paths: ["README.md"], message: "Fix" });
        expect(git(dir, ["rev-parse", `${committed.sha}^`])).toBe(base);
        expect(git(dir, ["show", `${committed.sha}:floors.toml`])).toBe("floor a");
        const saw = (name: string): string => readFileSync(join(dir, ".git", `${name}-saw`), "utf8");
        expect({ preCommit: saw("pre-commit"), commitMsg: saw("commit-msg") }).toEqual({
            preCommit: "floor a\nREADME.md\n",
            commitMsg: "floor a\nREADME.md\n",
        });
        expect(head(dir)).toBe(work);
        expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("work");
    });
});
