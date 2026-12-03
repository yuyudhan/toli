// `bin/toli commit` (R23): safe commits in a checkout many jawans share, without worktrees or tree copies.
//
// Each attempt reads the branch tip once (`old`), builds a private temporary index from it (GIT_INDEX_FILE), stages
// only the named paths and/or applies a patch of hunks, checks the staged set (it changes only the named paths, has
// no leaks, every staged lock file parses, it does not revert a recent commit), runs the project's pre-commit hook on
// exactly that commit and its commit-msg hook (commit-hooks.ts), writes the commit with
// `commit-tree` on `old`, and moves the branch with `update-ref <branch> <new> <old>`, which fails if it moved meanwhile.
// One retry rebuilds everything from the fresh tip; a second move is a refusal. The shared index and other jawans'
// staged or unstaged changes are never read, so a stale shared index can no longer revert anyone's commits.
// `--merge <ref>` starts the private index from the clean `git merge-tree` result instead and adds `<ref>` as second
// parent; the files the merge brought are then checked out into the shared index and working tree. A conflicted merge
// is refused unless `--resolved`: then the named working-tree files replace merge-tree's conflicted ones, every
// conflicted path must be named and marker-free, and the usual checks run on the result. A named path the merge
// conflicts on or changes that is in neither the working tree nor the merge result is resolved by deleting it. A
// resolved merge may also change paths the merge changed cleanly (an evil merge: fixes the bare result needs, by name
// or patch); they land in the same commit, listed in `Merge-amended:` trailers. A clean merge takes such fixes with
// `--resolved` too (it must then name one); without it, it refuses them except to a lock file it left stale (named or
// patched), still lock-checked.
// A `git merge` in progress (MERGE_HEAD) must be landed with `--merge <its sha>`: the commit then adopts it (merged
// files not named must match the merge result in the working tree, named ones may change it) and ends it with
// `git merge --quit`. Any other commit is refused while it is in progress, since it would drop the merged parent.
// `--patch-out` (toli's own checkout, e.g. a release install detached at a tag) runs the same build on HEAD in a
// private object directory and returns it as `git format-patch` text; no ref, index, working tree or runtime moves.
// `--branch <new> --from <base>` (commit-from.ts) runs it on <base> with the named paths' working-tree change against
// HEAD and creates <new> there; the checkout's branch, index and working tree stay as they are.
// `--branch <b>` the checkout is not on (CommitRequest.onto) moves only refs/heads/<b>, from <b>'s tip.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { Args } from "../core/args.ts";
import { currentBranch, git, gitOk, gitPaths, headSha } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { out, ToliError, warn } from "../core/util.ts";
import { activeRuntime, syncRuntime } from "../release/runtime.ts";
import { toliSelfCheckout } from "./builtin.ts";
import { commitTarget, fromTarget, requireOffCheckout } from "./commit-branch.ts";
import { buildCommit } from "./commit-build.ts";
import { commitFrom } from "./commit-from.ts";
import { type HookLimit, hookLimit } from "./commit-hooks.ts";
import { adoptsMerge } from "./commit-merge.ts";
import { syncCommittedWorktree } from "./commit-worktree.ts";
import { type CheckCover, type CommitCheck, commitCheck, coverText } from "./project-check.ts";
import { projectCloneDir } from "./projects.ts";
import { samePath } from "./workspace.ts";

// Word boundaries keep human sign-offs such as "<dev@gmail.com>" (contains "ai") intact.
const AI_TRAILER = /^(Co-authored-by|Co-Authored-By|Generated-by|Signed-off-by: .*\b(Claude|GPT|AI|omp|Oh My Pi)\b).*/i;

/** Remove AI attribution trailer lines, then trailing blank lines. */
export function stripAiTrailers(message: string): string {
    const lines = message.split(/\r?\n/).filter((line) => !AI_TRAILER.test(line.trim()));
    while (lines.length > 0 && (lines[lines.length - 1] as string).trim() === "") lines.pop();
    return lines.join("\n");
}

export type CommitRequest = {
    /** The checkout to commit in; its checked-out branch moves, unless `onto` names another. */
    dir: string;
    /**
     * The branch the checkout was checked to be on (commitTarget): the commit is refused when `dir` has moved to another
     * one since, instead of landing there.
     */
    branch?: string;
    /** Instead of `branch`: a local branch out in no worktree (requireOffCheckout), moved alone from its tip. */
    onto?: string;
    /** Paths (relative to `dir`) whose working-tree state is committed whole, deletions included. */
    paths: string[];
    /** Unified diffs (`git diff` output) whose hunks are committed, applied in order; the working tree is not read for them. */
    patches?: CommitPatch[];
    message: string;
    /** Commits (sha prefixes) this commit may revert on purpose. */
    allowRevert?: string[];
    /** A ref to merge: the commit gets it as second parent and starts from the clean merge result of the two. */
    merge?: string;
    /**
     * The merge's conflicts, if any, are resolved in the working tree: every conflicted path must be among `paths`,
     * free of conflict markers. Without it a conflicted merge is refused. With it, named or patched paths the merge
     * changed cleanly may change too (recorded as `Merge-amended:` trailers), on a clean merge as well.
     */
    resolved?: boolean;
    /** How long each of the project's commit hooks may run (DEFAULT_HOOK_LIMIT, src/projects/commit-hooks.ts, if absent). */
    hookLimit?: HookLimit;
    /** The declared build check: the commit lands only on files a pass of it covers (requireCommitCheck). */
    check?: CommitCheck;
};

/** One `--patch` file: its name as given (for errors) and its diff. */
export type CommitPatch = { name: string; diff: string };

/**
 * `files`: every path changed against the first parent; `merged`: those the merge brought in (not named); `amended`:
 * the merge-changed paths the commit changes again on top of the merge result (its `Merge-amended:` trailers);
 * `kept`: the named merge-changed paths whose working-tree file was still the branch tip's copy, committed as the
 * merge result instead; `patched`: the paths the `--patch` diffs change; `start`: the tree they went on (the merge
 * result, else `parent`); `check`: the pass of the declared check the commit landed on (null without a check in the
 * request).
 */
export type Committed = {
    sha: string;
    branch: string;
    parent: string;
    start: string;
    files: string[];
    merged: string[];
    amended: string[];
    kept: string[];
    patched: string[];
    check: CheckCover | null;
    attempts: number;
};

/** Test seam: runs after the commit object is written and before the branch moves. */
export type CommitHooks = { beforeUpdateRef?: (attempt: number) => void };

function attemptCommit(
    request: CommitRequest,
    attemptNo: number,
    hooks: CommitHooks,
    adopted: boolean,
): Committed | null {
    const { dir } = request;
    let branch: string;
    if (request.onto === undefined) {
        const checkedOut = currentBranch(dir);
        if (checkedOut === null) throw new ToliError(`refusing: ${dir} is on a detached HEAD; commit on a branch`);
        if (request.branch !== undefined && checkedOut !== request.branch)
            throw new ToliError(
                `refusing: ${dir} is on "${checkedOut}", but the commit was for "${request.branch}" (the checkout moved); nothing was committed`,
            );
        branch = checkedOut;
    } else {
        // Again for each attempt: a checkout that switched onto the branch since would be left behind by the move.
        requireOffCheckout(dir, request.onto);
        branch = request.onto;
    }
    const ref = `refs/heads/${branch}`;
    const parent = headSha(dir, ref);
    const { sha, subject, files, merge, amended, kept, patched, check } = buildCommit(request, parent, branch, adopted);
    hooks.beforeUpdateRef?.(attemptNo);
    const moved = git(dir, ["update-ref", "-m", `toli commit: ${subject}`, ref, sha, parent]);
    if (moved.code !== 0) return null;
    // A path the merge touches that ends as in `parent` (a conflict resolved by deleting it) has nothing to check out.
    const merged = merge?.files.filter((file) => files.includes(file)) ?? [];
    const start = merge?.tree ?? parent;
    return { sha, branch, parent, start, files, merged, amended, kept, patched, check, attempts: attemptNo };
}

/** A commit built for export: `patch` is its `git format-patch` text; no ref, index or working tree moved. */
export type PatchExport = { sha: string; parent: string; files: string[]; patch: string };

/**
 * Build the commit for the named paths and/or patch hunks on HEAD (a branch tip or a detached release tag) and
 * return it as `git format-patch` text, writing nothing to the checkout: no ref moves, and every object git writes
 * goes to a private object directory (the checkout's own is an alternate, read only) that is removed afterwards. All
 * the usual checks run. `--merge` has no patch form and is refused.
 */
export function exportPatch(request: CommitRequest): PatchExport {
    if (request.merge !== undefined || request.resolved === true)
        throw new ToliError("--patch-out cannot carry a merge: a patch is one commit on HEAD");
    if (request.paths.length === 0 && (request.patches ?? []).length === 0)
        throw new ToliError(
            'a patch needs paths after -- or --patch <file>: toli commit toli --patch-out <file> -m "..." -- <path>...',
        );
    const { dir } = request;
    const parent = headSha(dir);
    const objects = gitOk(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    const scratch = mkdtempSync(join(tmpdir(), "toli-patch-"));
    mkdirSync(join(scratch, "objects"));
    const saved = {
        directory: process.env.GIT_OBJECT_DIRECTORY,
        alternates: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    };
    process.env.GIT_OBJECT_DIRECTORY = join(scratch, "objects");
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [objects, saved.alternates].filter(Boolean).join(delimiter);
    try {
        const { sha, files } = buildCommit(request, parent, "HEAD", false);
        const patch = gitOk(dir, ["format-patch", "--stdout", "--no-signature", "-1", sha]);
        return { sha, parent, files, patch: `${patch}\n` };
    } finally {
        for (const [key, value] of [
            ["GIT_OBJECT_DIRECTORY", saved.directory],
            ["GIT_ALTERNATE_OBJECT_DIRECTORIES", saved.alternates],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(scratch, { recursive: true, force: true });
    }
}

/**
 * Commit the named paths and/or patch hunks (and/or a clean merge) onto the branch checked out in `request.dir` (see
 * the file comment). Throws a ToliError on every refusal; the branch, the shared index and the working tree are then
 * untouched.
 */
export function safeCommit(request: CommitRequest, hooks: CommitHooks = {}): Committed {
    if (request.paths.length === 0 && (request.patches ?? []).length === 0 && request.merge === undefined)
        throw new ToliError(
            'commit needs paths after -- or --patch <file>: toli commit <project> -m "..." -- <path>...',
        );
    if (request.resolved === true && request.merge === undefined)
        throw new ToliError("--resolved goes with --merge <ref>: it commits a merge whose conflicts you resolved");
    const adopted = request.onto === undefined && adoptsMerge(request.dir, request.merge);
    for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
        const committed = attemptCommit(request, attemptNo, hooks, adopted);
        if (committed === null) {
            if (attemptNo === 1) warn("toli: the branch moved while committing; retrying once from its new tip");
            continue;
        }
        // The checkout was not on the branch: its HEAD, index and working tree stay exactly as they were.
        if (request.onto !== undefined) return committed;
        // The adopted `git merge` is now committed: end it, leaving the index and working tree for the steps below.
        const quit = adopted ? git(request.dir, ["merge", "--quit"]) : null;
        if (quit !== null && quit.code !== 0)
            warn(
                `toli: committed, but the git merge is still marked in progress (git merge --quit): ${quit.stderr.trim()}`,
            );
        // The shared index still holds the old blobs of the committed files, and a resolved merge's conflict stages:
        // point the committed paths' entries at the commit (index only), so git status shows no phantom staged reverts
        // and no unmerged path, including a named one that ends as in the first parent (a conflict resolved to its
        // side). Other paths' entries are left as they are.
        const own = [...new Set([...committed.files, ...request.paths])].filter(
            (file) => !committed.merged.includes(file),
        );
        const synced = own.length === 0 ? null : git(request.dir, ["reset", "--quiet", committed.sha, "--", ...own]);
        if (synced !== null && synced.code !== 0)
            warn(
                `toli: committed, but the shared index was not refreshed (git reset -q -- <paths>): ${synced.stderr.trim()}`,
            );
        // The `--patch` hunks need not be in the working tree: bring each patched file to the commit where it still
        // holds the version the commit replaced; a file holding the user's own edit is left, with a warning. Named
        // paths were committed from their working-tree files, which already match.
        syncCommittedWorktree(request.dir, committed.sha, [committed.parent, committed.start], committed.patched);
        // The merged files were clean before the merge: bring the index and the working tree to the merge result. A
        // file the merge deletes that is already out of the index (an adopted `git merge` removed it) is done; naming
        // it would fail the whole restore, as git knows it from neither side. The merged names are file names, not
        // patterns: both calls read them literally, so a name holding `*` or `[` matches only itself.
        const pending =
            committed.merged.length === 0
                ? []
                : gitPaths(request.dir, [
                      "--literal-pathspecs",
                      "ls-files",
                      "-z",
                      `--with-tree=${committed.sha}`,
                      "--",
                      ...committed.merged,
                  ]);
        const restored =
            pending.length === 0
                ? null
                : git(request.dir, [
                      "--literal-pathspecs",
                      "restore",
                      `--source=${committed.sha}`,
                      "--staged",
                      "--worktree",
                      "--",
                      ...pending,
                  ]);
        if (restored !== null && restored.code !== 0)
            warn(
                `toli: committed, but the merged files were not checked out (git restore --source=${committed.sha.slice(0, 12)} --staged --worktree -- <paths>): ${restored.stderr.trim()}`,
            );
        return committed;
    }
    throw new ToliError(
        "refusing: the branch moved twice while committing (other jawans are committing too); nothing was committed. Run the same commit again.",
    );
}

/** Write `exported` to `file` and its sha256 (`sha256sum` format) to `<file>.sha256`, and say what was written. */
function writePatch(exported: PatchExport, file: string): void {
    const sha256 = createHash("sha256").update(exported.patch).digest("hex");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, exported.patch);
    writeFileSync(`${file}.sha256`, `${sha256}  ${basename(file)}\n`);
    out(`patch: ${file}`);
    out(`sha256: ${sha256}`);
    out(`on: ${exported.parent.slice(0, 12)} (${exported.files.length} files: ${exported.files.join(", ")})`);
    out("nothing was committed: HEAD, the branches and the runtime are unchanged; apply with git am on develop");
}

/**
 * `toli commit <project> [--task T<n>] [--branch <b> [--from <base>]] -m "<message>"... [--merge <ref> [--resolved]]
 * [--patch <file>]... [--allow-revert <sha>]... [--patch-out <file>] [-- <path>...]`; repeated `-m` values become
 * separate paragraphs, as with `git commit`, and repeated `--patch` files all apply, in the order given. `--branch`
 * names the branch the checkout must be on (commitTarget), or with `--from` the new branch cut from `<base>`
 * (commitFrom). `--patch-out` (toli's own checkout only) writes the commit as `git format-patch` text to `<file>`, with
 * its sha256 in `<file>.sha256`, instead of committing.
 */
export function commitCommand(argv: string[]): void {
    const args = new Args(argv, {
        booleans: ["resolved"],
        values: ["message", "task", "branch", "from", "patch", "allow-revert", "merge", "patch-out"],
    });
    args.maxPositional(1);
    const name = args.pos(0, "project");
    const patchOut = args.str("patch-out");
    const named = args.str("branch");
    const from = args.str("from");
    const merge = args.str("merge");
    if (from !== undefined && named === undefined)
        throw new ToliError(
            '--from <base> needs --branch <new>, the branch to create from it: toli commit <project> --branch <new> --from <base> -m "..." -- <path>...',
        );
    if (from !== undefined && patchOut !== undefined)
        throw new ToliError("--patch-out builds on HEAD: drop --from (git am applies the patch on any branch)");
    if (from !== undefined && (merge !== undefined || args.bool("resolved")))
        throw new ToliError("--from cannot carry a merge: it commits the named paths' change onto <base>");
    const toliRoot = patchOut === undefined ? null : toliSelfCheckout(name);
    if (patchOut !== undefined && toliRoot === null)
        throw new ToliError("--patch-out is for toli's own checkout: bin/toli commit toli --patch-out <file> ...");
    if (patchOut !== undefined && named !== undefined)
        throw new ToliError("--patch-out builds on HEAD: drop --branch (the patch names no branch; git am applies it)");
    const target: { dir: string; branch?: string; offCheckout?: boolean } =
        from !== undefined && named !== undefined
            ? fromTarget(name, args.str("task"), named)
            : toliRoot === null
              ? commitTarget(name, args.str("task"), named)
              : { dir: toliRoot };
    const { dir } = target;
    const paragraphs = args.all("message");
    if (paragraphs.length === 0) throw new ToliError('commit needs -m "<message>"');
    const message = stripAiTrailers(paragraphs.join("\n\n"));
    if (message.trim() === "") throw new ToliError("commit message is empty after removing AI trailers");
    const patches = args
        .all("patch")
        .map((file) => ({ name: file, diff: readFileSync(resolve(process.cwd(), file), "utf8") }));
    const check = commitCheck(name, args.str("task"), patchOut === undefined && merge === undefined);
    const on =
        target.branch === undefined ? {} : target.offCheckout ? { onto: target.branch } : { branch: target.branch };
    const request: CommitRequest = {
        dir,
        ...on,
        paths: args.rest.filter((file) => file !== ""),
        patches,
        ...(merge === undefined ? {} : { merge }),
        resolved: args.bool("resolved"),
        message,
        allowRevert: args.all("allow-revert"),
        hookLimit: hookLimit(name),
        ...(check === undefined ? {} : { check }),
    };
    if (patchOut !== undefined) {
        writePatch(exportPatch(request), resolve(process.cwd(), patchOut));
        return;
    }
    if (from !== undefined && target.branch !== undefined) {
        const created = commitFrom({ ...request, branch: target.branch, from });
        out(created.sha);
        if (created.check !== null) warn(coverText(created.check));
        warn(
            `toli: created ${created.branch} from ${from} (${created.base.slice(0, 12)}) with ${created.files.join(", ")}; ` +
                `the checkout stays on HEAD ${created.source.slice(0, 12)} with its index and working tree unchanged`,
        );
        return;
    }
    const committed = safeCommit(request);
    out(committed.sha);
    if (committed.check !== null) warn(coverText(committed.check));
    if (committed.amended.length > 0)
        warn(
            `toli: the merge commit also amends ${committed.amended.length} path(s) the merge itself changed, recorded as Merge-amended: trailers (review: git show --remerge-diff ${committed.sha.slice(0, 12)} -- <path>): ${committed.amended.join(", ")}`,
        );
    if (committed.kept.length > 0)
        warn(
            `toli: ${committed.kept.length} named path(s) still held the branch tip's copy of a file the merge changes; the merge result was committed and checked out instead: ${committed.kept.join(", ")}`,
        );
    // toli's own checkout: the live session runs the installed runtime, so move it to the new commit. Not after a
    // merge: the merged code has not passed `just check` here yet, so the runtime waits for `bin/toli self sync`.
    if (samePath(dir, paths.root()) && activeRuntime(dir) !== null) {
        if (merge !== undefined) {
            warn(
                "toli: merged, but the live runtime stays on the previous commit until the merge passes its check: run just check, then bin/toli self sync",
            );
            return;
        }
        try {
            syncRuntime(dir);
        } catch (error) {
            warn(
                `toli: committed, but the live runtime stays on the previous commit: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}

export function branchCommand(argv: string[]): void {
    const args = new Args(argv);
    args.maxPositional(2);
    const dir = projectCloneDir(args.pos(0, "project"));
    const branch = args.pos(1, "branch");
    gitOk(dir, ["check-ref-format", "--branch", branch]);
    const result = git(dir, ["switch", "-c", branch]);
    if (result.code !== 0)
        throw new ToliError(`git switch -c ${branch} failed: ${(result.stderr || result.stdout).trim()}`);
    out(`switched to new branch ${branch} in ${dir}`);
}
