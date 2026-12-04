// The commit `bin/toli commit` and `--patch-out` build (see commit.ts): stage the named paths and patch hunks in a
// private index on `parent`, run every check, and write the commit object. No ref moves here.
import { gitOk, gitPaths, nulPaths } from "../core/git.ts";
import { run, ToliError } from "../core/util.ts";
import type { CommitRequest } from "./commit.ts";
import { Attempt, absentPaths, applyPatches, checkLockFiles, checkReverts, isLockFile } from "./commit-checks.ts";
import { checkConflictBlocks, checkResolved } from "./commit-conflicts.ts";
import { commitMsgHook, DEFAULT_HOOK_LIMIT, preCommitHook } from "./commit-hooks.ts";
import { scanLeaks } from "./commit-leaks.ts";
import { checkMergeResult, cleanMerge, keepMerged, type Merge } from "./commit-merge.ts";
import { parseHunks } from "./diff-hunks.ts";
import { type CheckCover, requireCommitCheck } from "./project-check.ts";

/**
 * The commit built on `parent` before any ref moves; `merge` is the clean merge it starts from, if any, `amended`
 * the paths that merge changes which the commit changes again on top of its result (recorded as `Merge-amended:`),
 * `kept` the named paths that merge changes whose staged copy was the branch tip's, so the merge result was kept
 * (keepMerged), `patched` the paths the `--patch` diffs change on top of that start (their working-tree files were
 * not read), and `check` the pass of the project's declared check it lands on (null when the request carries no
 * check).
 */
export type Built = {
    sha: string;
    subject: string;
    files: string[];
    merge: Merge | null;
    amended: string[];
    kept: string[];
    patched: string[];
    check: CheckCover | null;
};

/** `attempt.gitOk` for a `-z` path listing, untrimmed (see nulPaths in core/git.ts). */
function attemptPaths(attempt: Attempt, args: string[]): string[] {
    const result = attempt.git(args);
    if (result.code !== 0)
        throw new ToliError(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
    return nulPaths(result.stdout);
}

/**
 * Build the commit for `request` on `parent` (the tip of `label`, a branch or HEAD) in a private index: stage, check
 * and `commit-tree`. `branch`: the branch it lands on (`label` unless given; null: a new branch), which the pre-commit
 * hook sees as its HEAD when that branch is at `parent`. Moves no ref; every refusal throws.
 */
export function buildCommit(
    request: CommitRequest,
    parent: string,
    label: string,
    adopted: boolean,
    branch: string | null = label,
): Built {
    const { dir } = request;
    const merge =
        request.merge === undefined
            ? null
            : cleanMerge(dir, parent, request.merge, {
                  resolved: request.resolved === true,
                  named: request.paths,
                  patched: (request.patches ?? []).length > 0,
                  adopted,
                  checkedOut: request.onto === undefined,
              });
    // The named paths and patch apply on top of the merge result; the merge itself needs no naming, except the
    // conflicted paths of a resolved merge, whose working-tree versions replace merge-tree's conflict markers.
    const start = merge?.tree ?? parent;
    const attempt = new Attempt(dir);
    try {
        attempt.gitOk(["read-tree", start]);
        const deleted = absentPaths(attempt, request.paths, merge);
        const added = request.paths.filter((file) => !deleted.includes(file));
        if (added.length > 0) attempt.gitOk(["add", "--all", "--", ...added]);
        // A named file only the merge changed is still the branch tip's copy in a checkout without a `git merge`:
        // keep the merge result for it (and for every such file a named folder holds) instead of that old copy.
        const kept = merge === null ? [] : keepMerged(attempt, parent, merge);
        const fromPatch = applyPatches(attempt, request.patches ?? []);
        const tree = attempt.gitOk(["write-tree"]);
        // Path listings use -z throughout: git C-quotes non-ASCII names otherwise, and those match no real path.
        const files = gitPaths(dir, ["diff", "--name-only", "-z", "--no-renames", parent, tree]);
        if (files.length === 0 && merge === null)
            throw new ToliError(`nothing to commit: the named paths match ${label} (${parent.slice(0, 12)})`);
        const own = gitPaths(dir, ["diff", "--name-only", "-z", "--no-renames", start, tree]);
        const named = new Set(
            own.length === 0
                ? []
                : gitPaths(dir, [
                      "diff",
                      "--name-only",
                      "-z",
                      "--no-renames",
                      start,
                      tree,
                      "--",
                      ...request.paths,
                      ...fromPatch,
                  ]),
        );
        const stray = own.filter((file) => !named.has(file));
        if (stray.length > 0)
            throw new ToliError(`refusing: the staged set changes paths that were not named: ${stray.join(", ")}`);
        // Before the slower checks and hooks: a commit, a merge included, lands only on files its project's declared
        // check passed on.
        const check =
            request.check === undefined
                ? null
                : requireCommitCheck(
                      request.check,
                      dir,
                      tree,
                      files,
                      merge === null ? undefined : { ref: merge.ref, parent, adopted: merge.adopted },
                  );
        const conflicts = merge?.conflicts ?? [];
        // Merge-changed paths the commit changes again on top of the merge result (an evil merge: a refreshed lock
        // file, fixes to files the ref added, an allowlist entry the merge left stale). A resolved merge, conflicted
        // or clean, or an adopted one commits them with it, named for review in `Merge-amended:` trailers; without
        // `--resolved` a clean merge refuses them except lock files (named or patched), whose merged text can be
        // stale by design and which checkLockFiles still checks.
        const amended =
            merge === null ? [] : own.filter((file) => merge.files.includes(file) && !conflicts.includes(file));
        const overlap =
            merge === null || merge.adopted || request.resolved === true
                ? []
                : amended.filter((file) => !isLockFile(file));
        if (overlap.length > 0)
            throw new ToliError(
                `refusing: ${overlap.join(", ")} changed by both the merge and the named paths; name them with --resolved to land the fixes in the merge commit (listed in Merge-amended: trailers), or commit the merge first`,
            );
        if (conflicts.length > 0) {
            const listed = new Set(
                request.paths.length === 0 ? [] : attemptPaths(attempt, ["ls-files", "-z", "--", ...request.paths]),
            );
            checkResolved(attempt, conflicts, (file) => named.has(file) || listed.has(file) || deleted.includes(file));
        }
        // Lock files get checkLockFiles' refusal, which says to regenerate them.
        checkConflictBlocks(
            attempt,
            own.filter((file) => !isLockFile(file)),
        );
        if (merge !== null) checkMergeResult(dir, parent, merge, tree, (file) => named.has(file));
        scanLeaks(attempt, parent, merge === null ? [parent] : [parent, merge.commit]);
        checkLockFiles(
            attempt,
            files,
            merge === null ? null : { ref: merge.ref, untouched: merge.files.filter((file) => !own.includes(file)) },
        );
        // Only the committer's own changes on top of the merge result can revert; what the merged ref brings cannot,
        // including the ref's own hunks a conflict resolution or an amendment kept as they are.
        const reviewed = [...conflicts, ...amended];
        const brought =
            merge === null || reviewed.length === 0
                ? []
                : parseHunks(
                      gitOk(dir, [
                          "diff",
                          "-U0",
                          "--no-color",
                          "--no-ext-diff",
                          "--find-renames",
                          gitOk(dir, ["merge-base", parent, merge.commit]),
                          merge.commit,
                          "--",
                          ...reviewed,
                      ]),
                  );
        checkReverts(dir, parent, tree, own, request.allowRevert ?? [], brought);
        const limit = request.hookLimit ?? DEFAULT_HOOK_LIMIT;
        preCommitHook(attempt, limit, parent, branch);
        const trailed =
            amended.length === 0
                ? request.message
                : attempt.gitOk(
                      [
                          "interpret-trailers",
                          "--no-divider",
                          "--if-exists",
                          "add",
                          ...amended.flatMap((file) => ["--trailer", `Merge-amended: ${file}`]),
                      ],
                      `${request.message}\n`,
                  );
        const message = commitMsgHook(attempt, trailed, limit, parent, branch);
        const parents = ["-p", parent, ...(merge === null ? [] : ["-p", merge.commit])];
        const author = request.author;
        const created = run(["git", "-C", dir, "commit-tree", tree, ...parents, "-F", "-"], {
            stdin: `${message}\n`,
            env:
                author === undefined
                    ? {}
                    : {
                          GIT_AUTHOR_NAME: author.name,
                          GIT_AUTHOR_EMAIL: author.email,
                          ...(author.date === "" ? {} : { GIT_AUTHOR_DATE: author.date }),
                      },
        });
        if (created.code !== 0)
            throw new ToliError(`git commit-tree failed: ${(created.stderr || created.stdout).trim()}`);
        const sha = created.stdout.trim();
        const patched = own.filter((file) => fromPatch.includes(file));
        return { sha, subject: message.split("\n")[0] ?? "", files, merge, amended, kept, patched, check };
    } finally {
        attempt.dispose();
    }
}
