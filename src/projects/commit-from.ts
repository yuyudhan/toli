// `bin/toli commit <project> --branch <new> --from <base> -- <paths>` (T489): commit the named paths' working-tree
// change as one commit on a new branch cut from <base>, for a shared clone whose own branch is not the base (say five
// fixers on one nightly branch, each offering a fix from origin/main). The change is what the named paths hold in the
// working tree against the checkout's HEAD, staged in a private index like every `bin/toli commit` (commit-build.ts),
// so the branch's earlier commits never come along. It is applied onto <base>'s tree, refused naming both when it does
// not apply there, and then goes through the same build as a plain commit: no stray paths, gitleaks, conflict markers,
// lock files, the revert guard against <base>'s history, the project's declared check, its pre-commit and commit-msg
// hooks. The branch is created with `update-ref <ref> <sha> ""`, which fails if it appeared meanwhile. The checkout's
// HEAD, branch, shared index and working tree are never written. `--patch-out --onto <ref>` (commit-patch-out.ts)
// carries the change onto its base the same way (carryChange).
import { git, nulPaths, resolveSha } from "../core/git.ts";
import { ToliError } from "../core/util.ts";
import { refExists } from "./base-branch.ts";
import type { CommitHooks, CommitPatch, CommitRequest } from "./commit.ts";
import { buildCommit } from "./commit-build.ts";
import { Attempt, absentPaths } from "./commit-checks.ts";
import type { CheckCover } from "./project-check.ts";

/** A `--from` commit: `branch` is the new branch, `from` the base it is cut from (any commit-ish). */
export type FromRequest = Omit<CommitRequest, "branch" | "merge" | "resolved"> & { branch: string; from: string };

/** The new branch's commit: `base` its parent (`from` resolved), `source` the HEAD the change was taken against. */
export type FromCommitted = {
    sha: string;
    branch: string;
    base: string;
    source: string;
    files: string[];
    check: CheckCover | null;
};

/** The flags that carry the named paths' working-tree change onto another base, and what each says on a refusal. */
const REMEDY = {
    "--from": (from: string) =>
        `nothing was committed. Port the change onto ${from} by hand, or commit it on a branch that has those commits`,
    "--onto": (from: string) =>
        `nothing was written. Port those files' change onto ${from} by hand, leave them out, or build the patch on ` +
        "HEAD (drop --onto) for the development machine to port",
};

/** The `git diff --cached` of a carried change: binary-safe; prefixes and options pinned against user config. */
const CARRY_DIFF = [
    "diff",
    "--cached",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];

/**
 * The working-tree change of `paths` against `source` (the checkout's HEAD) as a binary-safe diff, checked to apply
 * onto `base`'s tree; empty when the paths match `source`. Refuses a path in neither the working tree nor `source`,
 * and a change that does not apply, naming exactly the files whose hunks do not.
 */
function workingChange(
    dir: string,
    source: string,
    paths: string[],
    base: { sha: string; label: string },
    flag: keyof typeof REMEDY,
): string {
    const attempt = new Attempt(dir);
    try {
        attempt.gitOk(["read-tree", source]);
        absentPaths(attempt, paths, null);
        attempt.gitOk(["add", "--all", "--", ...paths]);
        // Untrimmed: `git apply` needs the patch's final newline.
        const diffed = attempt.git([...CARRY_DIFF, source, "--", ...paths]);
        if (diffed.code !== 0)
            throw new ToliError(`git diff --cached ${source} failed: ${(diffed.stderr || diffed.stdout).trim()}`);
        if (diffed.stdout === "") return "";
        const listed = attempt.git(["diff", "--cached", "--name-only", "-z", "--no-renames", source, "--", ...paths]);
        if (listed.code !== 0)
            throw new ToliError(`git diff --cached --name-only ${source} failed: ${listed.stderr.trim()}`);
        attempt.gitOk(["read-tree", base.sha]);
        if (attempt.git(["apply", "--cached", "--check", "-"], diffed.stdout).code === 0) return diffed.stdout;
        // Each file's hunks apply on their own: check them one by one to name exactly the files that fail. The diff
        // splits at its `diff --git` lines (no hunk or base85 line can start so) in the order of the -z listing.
        const files = nulPaths(listed.stdout);
        const failed = diffed.stdout.split(/^(?=diff --git )/m).flatMap((own, at) => {
            const applied = attempt.git(["apply", "--cached", "--check", "-"], own);
            return applied.code === 0 ? [] : [{ file: files[at], why: (applied.stderr || applied.stdout).trim() }];
        });
        const from = base.label;
        throw new ToliError(
            `refusing: the change to ${failed.map(({ file }) => file).join(", ")} (HEAD ${source.slice(0, 12)} to the ` +
                `working tree) does not apply onto ${from} (${base.sha.slice(0, 12)}): ` +
                `${failed.map(({ why }) => why).join("\n")}\n` +
                `Those files differ between HEAD and ${from} where the change touches them (HEAD carries commits ` +
                `${from} lacks, or ${from} changed the same lines); ${REMEDY[flag](from)}`,
        );
    } finally {
        attempt.dispose();
    }
}

/**
 * `request` carried onto `base`, a commit other than the checkout's HEAD `source`: the named paths' working-tree
 * change against `source` becomes the first patch, checked to apply on `base` (workingChange), ahead of the request's
 * own `--patch` hunks, which apply on `base` as given. The result names no paths, so `buildCommit` on `base` reads
 * nothing more from the working tree. Refuses an empty change with no hunks besides.
 */
export function carryChange(
    request: CommitRequest,
    source: string,
    base: { sha: string; label: string },
    flag: keyof typeof REMEDY,
): CommitRequest {
    const { dir, paths } = request;
    const patches = request.patches ?? [];
    const change = paths.length === 0 ? "" : workingChange(dir, source, paths, base, flag);
    if (change === "" && patches.length === 0)
        throw new ToliError(
            `nothing to commit: the named paths match HEAD (${source.slice(0, 12)}); ${flag} carries their ` +
                "working-tree change against HEAD, not the branch's commits",
        );
    const own: CommitPatch[] = change === "" ? [] : [{ name: "(the named paths' working-tree change)", diff: change }];
    return { ...request, paths: [], patches: [...own, ...patches] };
}

/**
 * Commit the named paths' working-tree change (and any `--patch` hunks after it) onto `request.from` as the new branch
 * `request.branch` (see the file comment). Throws a ToliError on every refusal; no ref is then created, and the
 * checkout's branch, index and working tree are untouched either way.
 */
export function commitFrom(request: FromRequest, hooks: CommitHooks = {}): FromCommitted {
    // `common`: the plain commit request; `branch` is not the branch its checkout is on, so it stays out.
    const { branch, from, ...common } = request;
    const { dir, paths } = common;
    const patches = common.patches ?? [];
    if (paths.length === 0 && patches.length === 0)
        throw new ToliError(
            'commit needs paths after -- or --patch <file>: toli commit <project> --branch <new> --from <base> -m "..." -- <path>...',
        );
    const ref = `refs/heads/${branch}`;
    if (refExists(dir, ref))
        throw new ToliError(
            `refusing: branch "${branch}" already exists; --from creates a new branch: name a new one, or commit on ` +
                `"${branch}" from a checkout on it (--branch ${branch} without --from)`,
        );
    const base = resolveSha(dir, from);
    if (base === null)
        throw new ToliError(
            `refusing: --from "${from}" names no commit in ${dir} (fetch it first: git -C ${dir} fetch)`,
        );
    const source = resolveSha(dir, "HEAD");
    if (source === null) throw new ToliError(`refusing: ${dir} has no HEAD commit to take the change against`);
    const carried = carryChange(common, source, { sha: base, label: from }, "--from");
    // The new branch does not exist yet: the hooks see HEAD detached at the base, the commit's parent.
    const built = buildCommit(carried, base, from, false, null);
    hooks.beforeUpdateRef?.(1);
    const created = git(dir, ["update-ref", "-m", `toli commit: ${built.subject}`, ref, built.sha, ""]);
    if (created.code !== 0)
        throw new ToliError(
            `refusing: branch "${branch}" was created by someone else while committing; nothing was committed. ` +
                "Name a new branch and run the commit again",
        );
    return { sha: built.sha, branch, base, source, files: built.files, check: built.check };
}
