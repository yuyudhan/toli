// The merge side of `bin/toli commit --merge` (src/projects/commit.ts): the merge-tree result it starts from, and the
// `git merge` in progress (MERGE_HEAD) it adopts.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkoutDirty, git, gitOk, gitPaths, nulPaths, resolveSha } from "../core/git.ts";
import { ToliError } from "../core/util.ts";
import { Attempt, isLockFile } from "./commit-checks.ts";

/**
 * `conflicts`: the paths `git merge-tree` could not merge; `tree` holds them with conflict markers. `adopted`: the
 * merge is the `git merge` in progress in the checkout, whose result is already in the working tree.
 */
export type Merge = {
    ref: string;
    commit: string;
    tree: string;
    files: string[];
    conflicts: string[];
    adopted: boolean;
};

/**
 * The merge of `ref` into `parent` (`git merge-tree --write-tree`, which touches neither index nor working tree).
 * Refuses a ref already contained in `parent`, a conflicted merge unless `resolved`, `resolved` on a clean merge
 * that names no fix (no path, no `patched` diff), and, when the result is `checkedOut` afterwards (the checkout is on
 * the branch; not for a commit onto another branch, CommitRequest.onto), local changes to the files it changes other
 * than the conflicted ones, the named lock files and, when `resolved`, the named paths (those hold the resolution and
 * its fixes). Named lock files replace the merged text: a lock file can merge cleanly yet miss what both sides added,
 * so the committer's regenerated one goes through `checkLockFiles` instead. An `adopted` merge (`git merge` already
 * wrote it into the working tree) instead refuses merged files not named whose working-tree or index copy differs
 * from the merge result (adoptedEdits): the commit would take the merge result and checking it out would overwrite them.
 */
export function cleanMerge(
    dir: string,
    parent: string,
    ref: string,
    options: { resolved: boolean; named: string[]; patched: boolean; adopted: boolean; checkedOut: boolean },
): Merge {
    const { resolved, named, patched, adopted, checkedOut } = options;
    const commit = resolveSha(dir, ref);
    if (commit === null) throw new ToliError(`--merge ${ref}: no such commit`);
    if (git(dir, ["merge-base", "--is-ancestor", commit, parent]).code === 0)
        throw new ToliError(`nothing to commit: ${ref} (${commit.slice(0, 12)}) is already merged`);
    // -z: names as stored, not C-quoted (core.quotePath), so they match real paths later (see commit.ts).
    const merged = git(dir, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", parent, commit]);
    if (merged.code !== 0 && merged.code !== 1)
        throw new ToliError(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim()}`);
    const [tree = "", ...listed] = nulPaths(merged.stdout);
    const conflicts = [...new Set(listed)];
    if (merged.code === 1 && !resolved)
        throw new ToliError(
            `refusing: merging ${ref} has conflicts in ${conflicts.join(", ")}; nothing was committed. ` +
                `Write the resolved files in the working tree (git show ${tree.slice(0, 12)}:<path> shows each with ` +
                `conflict markers), then run the same commit with --resolved -- ${conflicts.join(" ")}.`,
        );
    if (merged.code === 0 && resolved && named.length === 0 && !patched)
        throw new ToliError(
            `refusing: --resolved, but merging ${ref} has no conflicts and names no fixes; drop --resolved (on a clean merge it takes the fixes the merge result needs, after -- or as --patch)`,
        );
    const files = gitPaths(dir, ["diff", "--name-only", "-z", "--no-renames", parent, tree]);
    const regenerated = files.filter((file) => isLockFile(file) && named.includes(file));
    // Named paths hold the committer's version when the merge is adopted or resolved (an evil merge: fixes the bare
    // merge result needs, committed with it); buildCommit reports them as amended.
    const checked = files.filter(
        (file) =>
            !conflicts.includes(file) &&
            !regenerated.includes(file) &&
            !((adopted || resolved) && named.includes(file)),
    );
    if (adopted) {
        const edited = checked.length === 0 ? [] : adoptedEdits(dir, tree, checked);
        if (edited.length > 0)
            throw new ToliError(
                `refusing: ${edited.join(", ")} differ from the result of merging ${ref} (their working-tree or staged copy is not the merge result, which this commit would take and check out over them); name them to commit your version (as Merge-amended: trailers), or bring them back to the merge result (git checkout ${tree.slice(0, 12)} -- <path>)`,
            );
    } else if (checkedOut && checked.length > 0 && checkoutDirty(dir, { ignored: true, paths: checked })) {
        // Whether they differ comes from git exit statuses (checkoutDirty); `git status` only names them below.
        // Raw stdout: gitOk trims, which would eat the first line's leading status column (" M CHANGELOG.md").
        const listed = git(dir, [
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignored=matching",
            "--",
            ...checked,
        ]).stdout;
        const names = listed
            .split("\n")
            .filter(Boolean)
            .map((line) => line.slice(3));
        throw new ToliError(
            `refusing: local changes to files the merge changes: ${names.length > 0 ? names.join(", ") : checked.join(", ")}; commit or move them first, or name your fixes to them with --resolved to land them in the merge commit`,
        );
    }
    return { ref, commit, tree, files, conflicts, adopted };
}

/**
 * The `paths` an adopted merge changes cleanly whose shared-index or working-tree copy differs from `tree`, the merge
 * result, in `paths` order. The working tree is hashed afresh in a private index built from `tree` (no stat cache), so
 * an edit `git diff` skips (assume-unchanged, skip-worktree, a stale fsmonitor) is still found; the commit's checkout
 * of the merge result would overwrite it.
 */
function adoptedEdits(dir: string, tree: string, paths: string[]): string[] {
    const staged = gitPaths(dir, [
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--name-only",
        "-z",
        "--no-renames",
        tree,
        "--",
        ...paths,
    ]);
    const attempt = new Attempt(dir);
    try {
        attempt.gitOk(["read-tree", tree]);
        const listed = attempt.git(["--literal-pathspecs", "ls-files", "-z", "--", ...paths]);
        if (listed.code !== 0) throw new ToliError(`git ls-files failed: ${(listed.stderr || listed.stdout).trim()}`);
        const inTree = new Set(nulPaths(listed.stdout));
        // A path neither in the merge result nor on disk matches no pathspec `git add` accepts, and is no edit.
        const present = paths.filter(
            (file) => inTree.has(file) || lstatSync(resolve(dir, file), { throwIfNoEntry: false }) !== undefined,
        );
        if (present.length > 0) attempt.gitOk(["--literal-pathspecs", "add", "--all", "--force", "--", ...present]);
        const written = attempt.gitOk(["write-tree"]);
        const worktree = gitPaths(dir, [
            "--literal-pathspecs",
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            tree,
            written,
            "--",
            ...paths,
        ]);
        const changed = new Set([...staged, ...worktree]);
        return paths.filter((file) => changed.has(file));
    } finally {
        attempt.dispose();
    }
}

/**
 * The paths the merge changes cleanly that the staged set holds exactly as in `parent`, the branch tip: the named
 * working-tree files a checkout with no `git merge` in progress still has at the tip's copy (T309: naming them, one
 * by one or by folder, staged that old copy over the merge result). Their merge result is put back in the attempt's
 * index; returns them. An adopted merge's working tree holds the merge result, so a named path it dropped there was
 * deleted by the committer (T4992: a file the ref adds that the branch had moved away) and stays deleted, and one it
 * holds at the tip's copy is the committer's edit undoing the merged change: refused, naming them, rather than reset
 * (T1101), since a merge commit never undoes a merged change (checkMergeResult). Run after staging the named paths
 * and before any `--patch`, whose diffs checkMergeResult checks.
 */
export function keepMerged(attempt: Attempt, parent: string, merge: Merge): string[] {
    const candidates = merge.files.filter((file) => !merge.conflicts.includes(file));
    if (candidates.length === 0) return [];
    const staged = attempt.gitOk(["write-tree"]);
    const differ = new Set(
        gitPaths(attempt.dir, [
            "--literal-pathspecs",
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            parent,
            staged,
            "--",
            ...candidates,
        ]),
    );
    const same = candidates.filter((file) => !differ.has(file));
    const deleted = merge.adopted ? absentFrom(attempt.dir, staged, same) : new Set<string>();
    const stale = same.filter((file) => !deleted.has(file));
    if (stale.length > 0 && merge.adopted)
        throw new ToliError(
            `refusing: ${stale.join(", ")} are named but hold the branch tip's copy, undoing what merging ${merge.ref} changes there without a conflict; nothing was committed. The git merge in progress wrote the merge result there, so this is an edit, and a merge commit does not undo a merged change: bring them back to the merge result (git checkout ${merge.tree.slice(0, 12)} -- <path>) and name your fixes on top of it, or undo the merged change in a commit of its own`,
        );
    if (stale.length > 0) attempt.gitOk(["--literal-pathspecs", "reset", "--quiet", merge.tree, "--", ...stale]);
    return stale;
}

/** The `paths` that `tree` in `dir` does not hold. */
function absentFrom(dir: string, tree: string, paths: string[]): Set<string> {
    if (paths.length === 0) return new Set();
    const held = new Set(
        gitPaths(dir, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", tree, "--", ...paths]),
    );
    return new Set(paths.filter((file) => !held.has(file)));
}

/**
 * The last check of a merge commit's `tree` before it is written: `git merge-tree` run again must give the result
 * the build started from, every path where `tree` differs from it must be the committer's own (`owned`: conflicted,
 * named or patched), and no path the merge changes cleanly may end at the branch tip's copy (`parent`'s), which
 * would drop the merged side of it without any conflict, except a path an adopted merge's committer deleted (see
 * keepMerged). Refuses, naming the paths, when any of that fails.
 */
export function checkMergeResult(
    dir: string,
    parent: string,
    merge: Merge,
    tree: string,
    owned: (file: string) => boolean,
): void {
    const again = git(dir, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", parent, merge.commit]);
    const [fresh = ""] = nulPaths(again.stdout);
    if ((again.code !== 0 && again.code !== 1) || fresh !== merge.tree)
        throw new ToliError(
            `refusing: git merge-tree gave ${fresh.slice(0, 12) || "no tree"} for merging ${merge.ref}, not the ${merge.tree.slice(0, 12)} this commit was built on; nothing was committed. Run the same commit again`,
        );
    const differ = gitPaths(dir, ["diff", "--name-only", "-z", "--no-renames", merge.tree, tree]);
    const unowned = differ.filter((file) => !owned(file));
    if (unowned.length > 0)
        throw new ToliError(
            `refusing: the commit differs from the result of merging ${merge.ref} (git merge-tree ${merge.tree.slice(0, 12)}) in paths that were neither conflicted, named nor patched: ${unowned.join(", ")}; nothing was committed`,
        );
    const clean = differ.filter((file) => merge.files.includes(file) && !merge.conflicts.includes(file));
    if (clean.length === 0) return;
    const moved = new Set(
        gitPaths(dir, [
            "--literal-pathspecs",
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            parent,
            tree,
            "--",
            ...clean,
        ]),
    );
    const unmoved = clean.filter((file) => !moved.has(file));
    const deleted = merge.adopted ? absentFrom(dir, tree, unmoved) : new Set<string>();
    const stale = unmoved.filter((file) => !deleted.has(file));
    if (stale.length > 0)
        throw new ToliError(
            `refusing: the commit keeps the branch tip's copy of ${stale.join(", ")}, dropping what merging ${merge.ref} changes there without a conflict (git merge-tree ${merge.tree.slice(0, 12)}); nothing was committed. Leave them out so the merge result lands, or undo the merged change in a commit of its own`,
        );
}

/** The commits a `git merge` in progress in `dir` is merging (MERGE_HEAD); empty when none is. */
function mergeHeads(dir: string): string[] {
    const file = resolve(dir, gitOk(dir, ["rev-parse", "--git-path", "MERGE_HEAD"]));
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

/**
 * Whether a commit with `--merge <merge>` (or none) in `dir` adopts a `git merge` in progress there. It must name that
 * merge: a commit without it would record one parent and drop the merged one, and toli records only two parents. Both
 * sides are peeled to commits: `git merge <annotated tag>` writes the tag object to MERGE_HEAD, and the tag's name,
 * its sha and the commit it tags all name that merge (cleanMerge records the commit as the second parent, as git does).
 */
export function adoptsMerge(dir: string, merge: string | undefined): boolean {
    const pending = mergeHeads(dir);
    const [only] = pending;
    if (only === undefined) return false;
    const shown = pending.map((sha) => sha.slice(0, 12)).join(" ");
    if (pending.length > 1)
        throw new ToliError(
            `refusing: a git merge of ${pending.length} commits (${shown}) is in progress in ${dir}; bin/toli commit records one merged ref. End it (git merge --abort), then land each with --merge <ref>`,
        );
    if (merge === undefined)
        throw new ToliError(
            `refusing: a git merge of ${shown} is in progress in ${dir}; a commit without it would record one parent and drop ${shown}. Land the merge with --merge ${shown} (add --resolved when it had conflicts, naming the conflicted paths), or wait for whoever runs that merge to land it`,
        );
    const pendingCommit = resolveSha(dir, only);
    if (pendingCommit === null || resolveSha(dir, merge) !== pendingCommit)
        throw new ToliError(
            `refusing: a git merge of ${shown} is in progress in ${dir}, not of ${merge}; land that merge first (--merge ${shown}) or end it (git merge --abort)`,
        );
    return true;
}
