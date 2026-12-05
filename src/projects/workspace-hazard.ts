// What `bin/toli workspace prune` refuses to remove beyond unlanded commits and dirty files: a worktree git cannot
// remove safely, one whose half-finished git operation lives only in its git directory (T1177), or one whose
// submodules hold work that removal would delete (T1329).
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { git } from "../core/git.ts";

/** Per-worktree git state of an operation in progress, and what to call it. */
const OPERATIONS: readonly (readonly [string, string])[] = [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["sequencer", "cherry-pick or revert sequence"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["BISECT_LOG", "bisect"],
];

/** The git operation in progress in the checkout at `path`, its unreadable git state, or null for neither. */
function operationInProgress(path: string): string | null {
    for (const [name, label] of OPERATIONS) {
        const located = git(path, ["rev-parse", "--git-path", name]);
        if (located.code !== 0) return `its git state is unreadable: ${(located.stderr || located.stdout).trim()}`;
        if (existsSync(resolve(path, located.stdout.trim()))) return `${label} in progress`;
    }
    return null;
}

/**
 * Why the worktree at `path` (as git reports it) must stay though it is clean and pushed, or null. A path that is, or
 * runs through, a symlink stays: `git worktree remove` deletes what the link points at, outside the worktrees dir. A
 * merge, cherry-pick, revert, rebase or bisect in progress stays: its state is in the worktree's git directory and
 * `git status` can show clean. An unreadable git state stays, never counts as none.
 */
export function removalHazard(path: string): string | null {
    if (!existsSync(path)) return null;
    if (realpathSync(path) !== path) return "its path goes through a symlink";
    return operationInProgress(path);
}

export function plural(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** A worktree's submodules as far as removing it goes. */
export type SubmoduleCheck = {
    /** Why the submodules keep the worktree, or null when they hold nothing removal would lose. */
    hazard: string | null;
    /** Plain `git worktree remove` refuses: the worktree's git dir has `modules/` or a submodule is checked out. */
    present: boolean;
};

/** The git dirs under `dir` (a `modules/` dir), nested submodules' (`<gitdir>/modules/...`) included. */
function moduleGitDirs(dir: string, found: string[]): void {
    if (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects"))) {
        found.push(dir);
        const nested = join(dir, "modules");
        if (existsSync(nested)) moduleGitDirs(nested, found);
        return;
    }
    // A submodule's name may hold slashes, so its git dir can sit several levels down.
    for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory()) moduleGitDirs(join(dir, entry.name), found);
}

/** Commits in the git dir `gitDir` that no remote-tracking ref holds: HEAD, branches, tags and stash. */
function unpushedIn(gitDir: string): string | null {
    const counted = git(gitDir, ["rev-list", "--count", "HEAD", "--all", "--not", "--remotes"]);
    const count = counted.code === 0 ? Number.parseInt(counted.stdout.trim(), 10) : Number.NaN;
    if (!Number.isFinite(count)) return `unreadable history: ${(counted.stderr || counted.stdout).trim()}`;
    return count === 0 ? null : plural(count, "unpushed commit");
}

/**
 * The submodules of the clean, pushed worktree at `path` (as git reports it), checked the way the superproject is:
 * `git worktree remove --force` deletes each checked-out submodule's files and every submodule git dir under the
 * worktree's own git dir (`modules/`), deinitialised ones included, and under a submodule git dir inside the worktree
 * (a submodule added from a repo already there keeps its `.git` directory). So each checked-out submodule, nested ones
 * too, must have no changed or untracked (non-ignored) files of its own (whatever `submodule.<name>.ignore` hides from
 * the superproject's status) and no git operation in progress, and each of their git dirs no commit (HEAD, branch, tag
 * or stash) that is on none of its remote-tracking refs. Anything unreadable keeps the worktree.
 */
export function submoduleCheck(path: string): SubmoduleCheck {
    if (!existsSync(path)) return { hazard: null, present: false };
    const located = git(path, ["rev-parse", "--git-path", "modules"]);
    if (located.code !== 0)
        return { hazard: `its git state is unreadable: ${(located.stderr || located.stdout).trim()}`, present: true };
    const modules = resolve(path, located.stdout.trim());
    const listed = git(path, ["submodule", "foreach", "--quiet", "--recursive", 'printf "%s\\0" "$displaypath"']);
    if (listed.code !== 0)
        return { hazard: `its submodules are unreadable: ${(listed.stderr || listed.stdout).trim()}`, present: true };
    const checkedOut = listed.stdout.split("\0").filter(Boolean);
    const present = existsSync(modules) || checkedOut.length > 0;
    // Each git dir once, named by the checked-out submodule that uses it, else by where it sits.
    const gitDirs = new Map<string, string>();
    // Where removal deletes deinitialised submodules' git dirs: the worktree's `modules/`, and `modules/` under each
    // checked-out submodule git dir inside the worktree. Those under the worktree's `modules/` are found nested there.
    const roots = [modules];
    for (const sub of checkedOut) {
        const dir = join(path, sub);
        const status = git(dir, ["status", "--porcelain", "--untracked-files=all"]);
        if (status.code !== 0)
            return { hazard: `submodule ${sub}: unreadable git status: ${status.stderr.trim()}`, present };
        const dirty = status.stdout.split("\n").filter((line) => line !== "").length;
        if (dirty > 0) return { hazard: `submodule ${sub}: ${plural(dirty, "dirty file")}`, present };
        const operation = operationInProgress(dir);
        if (operation !== null) return { hazard: `submodule ${sub}: ${operation}`, present };
        const gitDir = git(dir, ["rev-parse", "--absolute-git-dir"]);
        if (gitDir.code !== 0)
            return { hazard: `submodule ${sub}: its git dir is unreadable: ${gitDir.stderr.trim()}`, present };
        const real = realpathSync(gitDir.stdout.trim());
        gitDirs.set(real, `submodule ${sub}`);
        if (!relative(path, real).startsWith("..")) roots.push(join(real, "modules"));
    }
    for (const root of roots) {
        if (!existsSync(root)) continue;
        const found: string[] = [];
        moduleGitDirs(root, found);
        for (const dir of found) {
            const real = realpathSync(dir);
            const place = root === modules ? `modules/${relative(modules, dir)}` : relative(path, dir);
            if (!gitDirs.has(real)) gitDirs.set(real, `submodule git dir ${place}`);
        }
    }
    for (const [gitDir, name] of gitDirs) {
        const unpushed = unpushedIn(gitDir);
        if (unpushed !== null) return { hazard: `${name}: ${unpushed}`, present };
    }
    return { hazard: null, present };
}
