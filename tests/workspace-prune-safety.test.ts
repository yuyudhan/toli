// `bin/toli workspace prune` never removes work that exists nowhere else (T1177). Every case here builds a finished,
// pushed task worktree, then makes it unsafe in one way, and asserts the worktree, its files and its branch survive.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, type Sandbox, sandbox, withProject } from "./helpers.ts";

type Fixture = { box: Sandbox; clone: string; holder: string };

/** The clone's origin repo path. */
function originOf(fx: Fixture): string {
    return fx.box.git(fx.clone, ["remote", "get-url", "origin"]);
}

/** Run git without throwing: its exit code and combined output. */
function tryGit(dir: string, args: string[], env: Record<string, string> = {}): { code: number; out: string } {
    const proc = Bun.spawnSync(["git", "-C", dir, ...args], {
        env: { ...process.env, ...GIT_ENV, ...env },
        stdout: "pipe",
        stderr: "pipe",
    });
    return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

/**
 * A worktree-per-task project with one task per title (`T1`, `T2`, ...): each has a worktree, one committed file and
 * that commit pushed to origin under the task branch, and each is `done` but those named in `open`.
 */
function finished(titles: string[], open: string[] = []): Fixture {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    for (const title of titles) box.ok(["task", "add", "app", title]);
    const holder = join(box.root, "projects", ".worktrees", "app");
    titles.forEach((title, index) => {
        const id = `T${index + 1}`;
        box.ok(["workspace", "prepare", id]);
        writeFileSync(join(holder, id, `${id}.txt`), `${id}\n`);
        box.ok(["commit", "app", "--task", id, "-m", id, "--", `${id}.txt`]);
        box.git(join(holder, id), ["push", "--quiet", "origin", branchOf(id, title)]);
        if (!open.includes(id)) box.ok(["task", "done", id]);
    });
    return { box, clone, holder };
}

function branchOf(id: string, title: string): string {
    return `toli/m1/${id}-${title.toLowerCase().replaceAll(" ", "-")}`;
}

function branchExists(fx: Fixture, branch: string): boolean {
    return fx.box.git(fx.clone, ["branch", "--list", branch]) !== "";
}

/**
 * Add a submodule `mod` to task `id`'s worktree from a fresh repo of one commit (`f`), then commit and push the
 * superproject: the worktree is clean and pushed, its submodule checked out on a commit its own origin holds.
 */
function addSubmodule(fx: Fixture, id: string): void {
    const worktree = join(fx.holder, id);
    const sub = join(fx.box.root, `sub-${id}`);
    mkdirSync(sub);
    fx.box.git(sub, ["init", "--quiet", "--initial-branch=main"]);
    writeFileSync(join(sub, "f"), "f\n");
    fx.box.git(sub, ["add", "f"]);
    fx.box.git(sub, ["commit", "--quiet", "-m", "sub"]);
    fx.box.git(worktree, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub, "mod"]);
    fx.box.git(worktree, ["commit", "--quiet", "-m", "add submodule"]);
    const branch = fx.box.git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
    fx.box.git(worktree, ["push", "--quiet", "origin", branch]);
}

describe("workspace prune safety", () => {
    test("a clean pushed worktree goes through plain `git worktree remove`; the branch stays; a lock stops it", () => {
        const fx = finished(["alpha", "beta"]);
        tryGit(join(fx.holder, "T2"), ["worktree", "lock", "."]);
        expect(fx.box.git(fx.clone, ["worktree", "list", "--porcelain"])).toContain("locked");

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("removed\tapp/T1\tpushed to origin\tbranch toli/m1/T1-alpha kept");
        expect(pruned).toMatch(/kept\tapp\/T2\tgit worktree remove failed: .*locked/);
        expect(existsSync(join(fx.holder, "T1"))).toBe(false);
        expect(existsSync(join(fx.holder, "T2", "T2.txt"))).toBe(true);
        expect(branchExists(fx, "toli/m1/T1-alpha")).toBe(true);
        expect(branchExists(fx, "toli/m1/T2-beta")).toBe(true);
        expect(fx.box.git(fx.clone, ["ls-remote", "origin", "toli/m1/T1-alpha"])).toContain("refs/heads/");
    }, 60_000);

    test("modified, staged and untracked files each keep a pushed worktree; an ignored file is not work", () => {
        const fx = finished(["modified", "staged", "untracked", "ignored"]);
        const at = (id: string, ...rest: string[]): string => join(fx.holder, id, ...rest);
        writeFileSync(at("T1", "T1.txt"), "changed\n");
        writeFileSync(at("T2", "new.txt"), "new\n");
        fx.box.git(at("T2"), ["add", "new.txt"]);
        writeFileSync(at("T3", "scratch.txt"), "scratch\n");
        // `.gitignore` is committed and pushed, so the worktree is clean but for the ignored build output.
        writeFileSync(at("T4", ".gitignore"), "build/\n");
        fx.box.git(at("T4"), ["add", ".gitignore"]);
        fx.box.git(at("T4"), ["commit", "--quiet", "-m", "ignore build"]);
        fx.box.git(at("T4"), ["push", "--quiet", "origin", "toli/m1/T4-ignored"]);
        mkdirSync(at("T4", "build"));
        writeFileSync(at("T4", "build", "out.bin"), "artifact\n");

        const pruned = fx.box.ok(["workspace", "prune"]);
        for (const id of ["T1", "T2", "T3"]) expect(pruned).toContain(`projects/.worktrees/app/${id}: `);
        expect(pruned).toContain("T1: 1 unlanded commit / 1 dirty file");
        expect(pruned).toContain("T2: 1 unlanded commit / 1 dirty file");
        expect(pruned).toContain("T3: 1 unlanded commit / 1 dirty file");
        expect(readFileSync(at("T1", "T1.txt"), "utf8")).toBe("changed\n");
        expect(existsSync(at("T2", "new.txt"))).toBe(true);
        expect(existsSync(at("T3", "scratch.txt"))).toBe(true);
        expect(pruned).toContain("removed\tapp/T4\tpushed to origin\tbranch toli/m1/T4-ignored kept");
        expect(existsSync(at("T4"))).toBe(false);
    }, 60_000);

    test("a commit not on origin keeps it, whatever a stale tracking ref says, and so does another branch name", () => {
        const fx = finished(["ahead", "rewound", "elsewhere"]);
        const at = (id: string): string => join(fx.holder, id);
        writeFileSync(join(at("T1"), "more.txt"), "more\n");
        fx.box.ok(["commit", "app", "--task", "T1", "-m", "more", "--", "more.txt"]);
        // T2's branch was force-moved on origin to history without its commit; this clone's tracking ref is stale.
        const origin = originOf(fx);
        fx.box.git(origin, ["update-ref", "refs/heads/toli/m1/T2-rewound", "refs/heads/main"]);
        expect(
            fx.box.git(fx.clone, [
                "merge-base",
                "--is-ancestor",
                "toli/m1/T2-rewound",
                "refs/remotes/origin/toli/m1/T2-rewound",
            ]),
        ).toBe("");
        // T3's commit is on origin only under another name.
        fx.box.git(origin, ["update-ref", "-d", "refs/heads/toli/m1/T3-elsewhere"]);
        fx.box.git(at("T3"), ["push", "--quiet", "origin", "HEAD:refs/heads/other-name"]);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("projects/.worktrees/app/T1: 2 unlanded commits / 0 dirty files");
        expect(pruned).toContain("projects/.worktrees/app/T2: 1 unlanded commit / 0 dirty files");
        expect(pruned).toContain("projects/.worktrees/app/T3: 1 unlanded commit / 0 dirty files");
        for (const id of ["T1", "T2", "T3"]) expect(existsSync(join(at(id), `${id}.txt`))).toBe(true);
    }, 60_000);

    test("a detached HEAD is never proven pushed: extra commits and even a pushed tip stay", () => {
        const fx = finished(["extra", "tip"]);
        const at = (id: string): string => join(fx.holder, id);
        for (const id of ["T1", "T2"]) fx.box.git(at(id), ["checkout", "--quiet", "--detach"]);
        fx.box.git(at("T1"), ["commit", "--quiet", "--allow-empty", "-m", "detached work"]);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("projects/.worktrees/app/T1: 2 unlanded commits / 0 dirty files");
        expect(pruned).toContain("projects/.worktrees/app/T2: 1 unlanded commit / 0 dirty files");
        expect(existsSync(at("T1"))).toBe(true);
        expect(existsSync(at("T2"))).toBe(true);
    }, 60_000);

    test("a stash is repo-wide: removing the clean worktree it came from keeps the stash entry", () => {
        const fx = finished(["stashed"]);
        const worktree = join(fx.holder, "T1");
        writeFileSync(join(worktree, "T1.txt"), "stashed work\n");
        fx.box.git(worktree, ["stash", "push", "--quiet", "-m", "wip"]);
        expect(fx.box.git(worktree, ["status", "--porcelain"])).toBe("");

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("removed\tapp/T1\tpushed to origin\t");
        expect(fx.box.git(fx.clone, ["stash", "list"])).toContain("wip");
        expect(fx.box.git(fx.clone, ["stash", "show", "-p", "stash@{0}"])).toContain("+stashed work");
    }, 60_000);

    test("a merge, a cherry-pick and a rebase in progress keep a worktree whose status is clean", () => {
        const fx = finished(["merging", "picking", "rebasing"]);
        const at = (id: string): string => join(fx.holder, id);
        for (const id of ["T1", "T2"]) {
            const empty = fx.box.git(at(id), ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "empty"]);
            if (id === "T1") fx.box.git(at(id), ["merge", "--quiet", "--no-ff", "--no-commit", empty]);
            else expect(tryGit(at(id), ["cherry-pick", empty]).code).not.toBe(0);
        }
        const editor = { GIT_SEQUENCE_EDITOR: `sh -c 'echo break > "$1"' --` };
        expect(tryGit(at("T3"), ["rebase", "--quiet", "-i", "main"], editor).code).toBe(0);
        for (const id of ["T1", "T2", "T3"]) expect(fx.box.git(at(id), ["status", "--porcelain"])).toBe("");

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\tmerge in progress");
        expect(pruned).toContain("kept\tapp/T2\tcherry-pick in progress");
        expect(pruned).toContain("kept\tapp/T3\trebase in progress");
        for (const id of ["T1", "T2", "T3"]) expect(existsSync(at(id))).toBe(true);
    }, 60_000);

    test("tasks that are queued, active, held or missing from the backlog keep their pushed worktrees", () => {
        const fx = finished(["queued", "active", "held"], ["T1", "T2", "T3"]);
        const at = (id: string): string => join(fx.holder, id);
        fx.box.ok(["task", "start", "T2"]);
        fx.box.ok(["task", "start", "T3"]);
        fx.box.ok(["task", "hold", "T3", "--question", "q?", "--option", "a => x", "--option", "b => y"]);
        fx.box.git(fx.clone, ["worktree", "add", "--quiet", "-b", "orphan", join(fx.holder, "T9"), "main"]);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\ttask is queued");
        expect(pruned).toContain("kept\tapp/T2\ttask is active");
        expect(pruned).toContain("kept\tapp/T3\ttask is held");
        expect(pruned).toContain("kept\tapp/T9\tno task with this id in the backlog");
        for (const id of ["T1", "T2", "T3", "T9"]) expect(existsSync(at(id))).toBe(true);
    }, 60_000);

    test("a landed worktree's branch is kept when another worktree has it checked out", () => {
        const fx = finished(["shared"]);
        fx.box.git(fx.clone, ["merge", "--quiet", "--no-ff", "-m", "merge T1", "toli/m1/T1-shared"]);
        const other = join(fx.box.root, "elsewhere");
        fx.box.git(fx.clone, ["worktree", "add", "--quiet", "--force", other, "toli/m1/T1-shared"]);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toMatch(
            /removed\tapp\/T1\tlanded on main\tbranch toli\/m1\/T1-shared kept: checked out in .*elsewhere/,
        );
        expect(existsSync(join(fx.holder, "T1"))).toBe(false);
        expect(branchExists(fx, "toli/m1/T1-shared")).toBe(true);
        expect(fx.box.git(other, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("toli/m1/T1-shared");
    }, 60_000);

    test("a clean worktree with pushed submodules is removed; a lock still stops one", () => {
        const fx = finished(["modular", "locked"]);
        for (const id of ["T1", "T2"]) addSubmodule(fx, id);
        tryGit(join(fx.holder, "T2"), ["worktree", "lock", "."]);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("removed\tapp/T1\tpushed to origin\tbranch toli/m1/T1-modular kept");
        expect(existsSync(join(fx.holder, "T1"))).toBe(false);
        expect(pruned).toMatch(/kept\tapp\/T2\tgit worktree remove failed: .*locked/);
        expect(existsSync(join(fx.holder, "T2", "mod", "f"))).toBe(true);
    }, 60_000);

    test("a dirty submodule keeps the worktree, even when the superproject's status ignores it", () => {
        const fx = finished(["modified", "untracked"]);
        for (const id of ["T1", "T2"]) addSubmodule(fx, id);
        fx.box.git(fx.clone, ["config", "submodule.mod.ignore", "all"]);
        writeFileSync(join(fx.holder, "T1", "mod", "f"), "changed\n");
        writeFileSync(join(fx.holder, "T2", "mod", "scratch"), "scratch\n");
        for (const id of ["T1", "T2"]) expect(fx.box.git(join(fx.holder, id), ["status", "--porcelain"])).toBe("");

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\tsubmodule mod: 1 dirty file");
        expect(pruned).toContain("kept\tapp/T2\tsubmodule mod: 1 dirty file");
        expect(readFileSync(join(fx.holder, "T1", "mod", "f"), "utf8")).toBe("changed\n");
        expect(existsSync(join(fx.holder, "T2", "mod", "scratch"))).toBe(true);
    }, 60_000);

    test("a submodule commit not on the submodule's origin keeps the worktree, checked out or deinitialised", () => {
        const fx = finished(["recorded", "deinit"]);
        for (const id of ["T1", "T2"]) {
            addSubmodule(fx, id);
            fx.box.git(join(fx.holder, id, "mod"), ["commit", "--quiet", "--allow-empty", "-m", "local only"]);
        }
        // T1's superproject records the submodule commit and is pushed: only the submodule's own origin lacks it.
        const t1 = join(fx.holder, "T1");
        fx.box.git(t1, ["commit", "--quiet", "-am", "bump mod"]);
        fx.box.git(t1, ["push", "--quiet", "origin", "toli/m1/T1-recorded"]);
        // T2's submodule is deinitialised: its commit lives only in the worktree's git dir, which removal deletes.
        const t2 = join(fx.holder, "T2");
        fx.box.git(t2, ["submodule", "deinit", "--quiet", "--force", "mod"]);
        expect(fx.box.git(t2, ["status", "--porcelain"])).toBe("");

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\tsubmodule mod: 1 unpushed commit");
        expect(pruned).toContain("kept\tapp/T2\tsubmodule git dir modules/mod: 1 unpushed commit");
        expect(existsSync(join(t1, "mod", "f"))).toBe(true);
        expect(existsSync(t2)).toBe(true);
    }, 60_000);

    // `..outer` is inside the worktree though its relative path starts with `..` (T5232).
    for (const dir of ["outer", "..outer"]) {
        test(`a deinitialised submodule of a submodule whose git dir is in the worktree (${dir}) keeps the worktree`, () => {
            const fx = finished(["intree"]);
            const worktree = join(fx.holder, "T1");
            const origin = (name: string): string => {
                const repo = join(fx.box.root, `${name}-origin`);
                mkdirSync(repo);
                fx.box.git(repo, ["init", "--quiet", "--initial-branch=main"]);
                fx.box.git(repo, ["commit", "--quiet", "--allow-empty", "-m", name]);
                return repo;
            };
            const origins = { outer: origin("outer"), nested: origin("nested") };
            // `dir` is cloned inside the worktree, so its git dir is `<dir>/.git` and its submodules' sit under it.
            const outer = join(worktree, dir);
            fx.box.git(worktree, ["clone", "--quiet", origins.outer, dir]);
            fx.box.git(outer, [
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "--quiet",
                origins.nested,
                "nested",
            ]);
            fx.box.git(outer, ["commit", "--quiet", "-m", "add nested"]);
            fx.box.git(outer, ["push", "--quiet", "origin", "HEAD:refs/heads/nest"]);
            fx.box.git(join(outer, "nested"), ["commit", "--quiet", "--allow-empty", "-m", "local only"]);
            fx.box.git(outer, ["submodule", "deinit", "--quiet", "--force", "nested"]);
            fx.box.git(worktree, [
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "--quiet",
                origins.outer,
                dir,
            ]);
            fx.box.git(worktree, ["commit", "--quiet", "-m", "add outer"]);
            fx.box.git(worktree, ["push", "--quiet", "origin", "toli/m1/T1-intree"]);
            expect(fx.box.git(worktree, ["status", "--porcelain"])).toBe("");
            expect(fx.box.git(outer, ["status", "--porcelain"])).toBe("");

            const pruned = fx.box.ok(["workspace", "prune"]);
            expect(pruned).toContain(`kept\tapp/T1\tsubmodule git dir ${dir}/.git/modules/nested: 1 unpushed commit`);
            expect(existsSync(join(outer, ".git", "modules", "nested"))).toBe(true);
        }, 60_000);
    }

    test("a submodule with a rebase in progress keeps the worktree", () => {
        const fx = finished(["rebasing"]);
        addSubmodule(fx, "T1");
        const mod = join(fx.holder, "T1", "mod");
        const editor = { GIT_SEQUENCE_EDITOR: `sh -c 'echo break > "$1"' --` };
        expect(tryGit(mod, ["rebase", "--quiet", "-i", "HEAD"], editor).code).toBe(0);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\tsubmodule mod: rebase in progress");
        expect(existsSync(join(mod, "f"))).toBe(true);
    }, 60_000);

    test("a worktree path that is a symlink is kept: git would delete what it points at", () => {
        const fx = finished(["linked"]);
        const real = join(fx.box.root, "outside", "T1");
        mkdirSync(join(fx.box.root, "outside"));
        const link = join(fx.holder, "T1");
        renameSync(link, real);
        symlinkSync(real, link);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);

        const pruned = fx.box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\tits path goes through a symlink");
        expect(existsSync(join(real, "T1.txt"))).toBe(true);
        expect(existsSync(join(real, ".git"))).toBe(true);
    }, 60_000);
});
