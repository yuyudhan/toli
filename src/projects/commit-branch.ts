// The branch `bin/toli commit` lands on (src/projects/commit.ts): the project's working branch or the task's own, and
// besides them the branch `--branch <b>` names (checked out in the checkout, or a local branch no worktree has out,
// committed from a private index without touching the checkout; from a task's per-task workspace only the task's own
// branch), the running task's own branch (the project's task-branch pattern, or `toli/<id>-*`), and the project's
// declared release-branch patterns (`project set --release-branches`). The default branch stays refused to those three
// unless the project's mode commits straight to it. `--branch <new> --from <base>` (fromTarget) names a new branch
// instead, which the checkout never switches to.
import { currentBranch, git, gitOk, resolveSha } from "../core/git.ts";
import { addressName } from "../core/persona.ts";
import { run, ToliError } from "../core/util.ts";
import { DEVELOP_BRANCH, RELEASE_BRANCH } from "../release/release.ts";
import { originDefault, refExists } from "./base-branch.ts";
import { toliSelfCheckout } from "./builtin.ts";
import { findProject, type Project } from "./projects.ts";
import { DEFAULT_TASK_BRANCH, perTask } from "./strategy.ts";
import { requireTaskBranch } from "./task-branch.ts";
import { workDir } from "./workspace.ts";

/** The task-branch shape toli has always recognised besides the project's own pattern. */
export const PLAIN_TASK_BRANCH = "toli/<id>-<slug>";

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Refuse a `--branch` value git would not take as a branch name. */
function requireValidBranchName(named: string): void {
    if (run(["git", "check-ref-format", "--branch", named]).code !== 0)
        throw new ToliError(`--branch "${named}" is not a valid branch name`);
}

/** `--branch <b>` on toli's own checkout: refuse an invalid name, a detached HEAD, and a checkout on any branch but `<b>`. */
function requireNamedBranch(dir: string, actual: string | null, named: string): void {
    requireValidBranchName(named);
    if (actual === named) return;
    throw new ToliError(
        `refusing: ${dir} is on ${actual === null ? "a detached HEAD" : `"${actual}"`}, but --branch names "${named}": ` +
            `commit from the branch it names (git -C ${dir} switch ${named}, only with a clean tree), ` +
            "or name the branch the work is on",
    );
}

/**
 * `--branch <b>` for a branch the checkout is not on: `<b>` must be a valid name, an existing local branch, and out in
 * no worktree (moving a branch another checkout has out would leave its index and working tree behind it). The commit
 * then lands on refs/heads/<b> from a private index (src/projects/commit.ts), leaving this checkout alone.
 */
export function requireOffCheckout(dir: string, named: string): void {
    requireValidBranchName(named);
    if (!refExists(dir, `refs/heads/${named}`))
        throw new ToliError(
            `refusing: --branch "${named}" is not a local branch of ${dir}, and the checkout is not on it: create it ` +
                `where it starts (git -C ${dir} branch ${named} <start>), then commit again`,
        );
    const listed = gitOk(dir, ["worktree", "list", "--porcelain"]).split("\n");
    const holder = listed.indexOf(`branch refs/heads/${named}`);
    if (holder === -1) return;
    const path = listed
        .slice(0, holder)
        .reverse()
        .find((line) => line.startsWith("worktree "))
        ?.slice("worktree ".length);
    throw new ToliError(
        `refusing: --branch "${named}" is checked out in ${path ?? "another worktree"}, which moving it from here would ` +
            "leave behind; commit from that checkout instead, where the branch is checked out",
    );
}

/**
 * The commit's compare-and-swap: move `branch` from `parent` to `sha` and say whether it moved. False means the
 * branch only moved forward meanwhile (its tip still descends from `parent`: another commit landed), so a rebuild on
 * the new tip keeps every commit. A tip that does not descend from `parent` (rewound, rewritten or deleted meanwhile,
 * e.g. by a hook) is refused, the branch left where it was found: building on it would silently drop the commits
 * between.
 */
export function moveBranch(dir: string, branch: string, sha: string, parent: string, subject: string): boolean {
    const ref = `refs/heads/${branch}`;
    if (git(dir, ["update-ref", "-m", `toli commit: ${subject}`, ref, sha, parent]).code === 0) return true;
    const tip = resolveSha(dir, ref);
    if (tip !== null && git(dir, ["merge-base", "--is-ancestor", parent, tip]).code === 0) return false;
    throw new ToliError(
        `refusing: branch "${branch}" was moved back or rewritten while committing: it was ${parent.slice(0, 12)} when ` +
            `the commit started and is now ${tip === null ? "gone" : tip.slice(0, 12)}, which does not descend from it ` +
            "(a hook or another tool reset it); nothing was committed and the branch was left as found. Check what " +
            `moved it (git reflog ${branch}), then run the same commit again.`,
    );
}

/**
 * `--branch <b>` from a task's per-task workspace that follows `recorded`: refuse any other branch, since a task
 * follows one branch (a second ticket on its own branch is its own task), and never point at a rename, re-cut or
 * deletion of the task's branch as a way around it (T1406).
 */
function requireOneTaskBranch(id: string, recorded: string, named: string): void {
    if (named === recorded) return;
    throw new ToliError(
        `refusing: ${id} follows one branch, "${recorded}", and --branch names "${named}": one task per branch. ` +
            `Work for another branch (another ticket, say) is a task of its own, with its own workspace: ask ` +
            `${addressName()} for one. Never delete, rename or re-cut ${id}'s branch to get past this.`,
    );
}

/**
 * A task-branch pattern (`<project>`, `<machine>`, `<id>`, `<slug>`) as an anchored regular expression, each
 * placeholder matching the regular-expression source `parts` gives it.
 */
export function branchPatternRegExp(
    pattern: string,
    parts: Record<"project" | "machine" | "id" | "slug", string>,
): RegExp {
    const source = pattern
        .split(/(<(?:project|machine|id|slug)>)/)
        .map((piece) => {
            const part = /^<(project|machine|id|slug)>$/.exec(piece)?.[1] as keyof typeof parts | undefined;
            return part === undefined ? escapeRegExp(piece) : parts[part];
        })
        .join("");
    return new RegExp(`^${source}$`);
}

/**
 * Whether `branch` is task `id`'s own branch: the project's task-branch pattern (DEFAULT_TASK_BRANCH when unset) or
 * `toli/<id>-<slug>`, with any machine and slug, this project's name and exactly this id.
 */
function isTaskBranchOf(branch: string, id: string, project: Pick<Project, "name" | "taskBranch">): boolean {
    const parts = {
        project: escapeRegExp(project.name),
        machine: "[^/]+",
        id: escapeRegExp(id.toUpperCase()),
        slug: ".+",
    };
    return [project.taskBranch ?? DEFAULT_TASK_BRANCH, PLAIN_TASK_BRANCH].some((pattern) =>
        branchPatternRegExp(pattern, parts).test(branch),
    );
}

/** A `--release-branches` glob as a regular expression: `*` matches any run of characters (`/` included), `?` one. */
function globRegExp(pattern: string): RegExp {
    const source = pattern
        .split("")
        .map((char) => (char === "*" ? ".*" : char === "?" ? "." : escapeRegExp(char)))
        .join("");
    return new RegExp(`^${source}$`);
}

/** Whether `branch` matches one of the project's declared release-branch patterns. */
export function isReleaseBranch(branch: string, patterns: readonly string[] | undefined): boolean {
    return (patterns ?? []).some((pattern) => globRegExp(pattern).test(branch));
}

/**
 * `project set --release-branches`: comma-separated globs (`release/*,hotfix-*`), each a valid branch name once its
 * wildcards are filled in; or `none` (null) to clear them.
 */
export function parseReleaseBranches(value: string | undefined): string[] | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    const patterns = value
        .split(",")
        .map((pattern) => pattern.trim())
        .filter((pattern) => pattern !== "");
    if (patterns.length === 0)
        throw new ToliError('--release-branches needs one or more comma-separated patterns (release/*), or "none"');
    for (const pattern of patterns)
        if (run(["git", "check-ref-format", "--branch", pattern.replace(/[*?]/g, "x")]).code !== 0)
            throw new ToliError(`--release-branches pattern "${pattern}" is not a valid branch name pattern`);
    return [...new Set(patterns)];
}

/**
 * Refuse `branch` when it is `main` or origin's default branch, the project delivers through pull requests (any mode
 * but `commit`) and it is not the project's own fixed working branch: that work reaches it by a reviewed merge.
 */
function requireNotDefaultBranch(project: Project, dir: string, branch: string): void {
    if (project.mode === "commit" || branch === project.branch) return;
    if (branch !== "main" && branch !== originDefault(dir)) return;
    throw new ToliError(
        `refusing: "${branch}" is ${project.name}'s default branch and ${project.name} delivers through pull requests ` +
            `(mode=${project.mode}), so work reaches it by a merge, not a commit: commit on the task or piece branch ` +
            `instead (git -C ${dir} switch <b>, then --branch <b>); only the user changes the mode (bin/toli project ` +
            `set ${project.name} --mode commit)`,
    );
}

/** Refuse when the project has a fixed working branch and the clone is on another branch. */
function requireWorkingBranch(project: Project, dir: string, actual: string): void {
    const expected = project.branch;
    if (!expected || actual === expected) return;
    throw new ToliError(
        `refusing: projects/${project.name} is on "${actual}", but its working branch is "${expected}". ` +
            `If this work belongs on "${expected}", switch first (git -C ${dir} switch ${expected}, only with a clean tree); ` +
            `if your brief names "${actual}" as this work's branch, pass --branch ${actual}; ` +
            `otherwise ask ${addressName()}, and change the setting only on their word (bin/toli project set ${project.name} --branch <b>|none).`,
    );
}

/**
 * The checkout to commit in and the branch the commit lands on (CommitRequest.branch); `offCheckout`: the checkout is
 * not on it (`--branch <b>`, requireOffCheckout), so the commit lands on refs/heads/<b> from a private index
 * (CommitRequest.onto) and leaves the checkout, its index and working tree alone.
 */
export type CommitTarget = { dir: string; branch: string; offCheckout: boolean };

/** toli's own checkout: on `develop` when it exists, or on the branch `named` (`--branch`) except RELEASE_BRANCH. */
function selfCommitTarget(root: string, named: string | undefined): CommitTarget {
    const branch = currentBranch(root);
    if (branch === null)
        throw new ToliError(
            "refusing: toli's checkout is on a detached HEAD (a release install), which commits move nowhere; " +
                'produce a patch for the development machine instead: bin/toli commit toli --patch-out <file> -m "<message>" -- <paths>. ' +
                "It leaves HEAD, the branches and the runtime alone (docs/development.md, release installs).",
        );
    if (named !== undefined) {
        requireNamedBranch(root, branch, named);
        if (named === RELEASE_BRANCH)
            throw new ToliError(
                `refusing: --branch ${named}: toli's ${RELEASE_BRANCH} moves only at a release (just release); toli's own work lands on ${DEVELOP_BRANCH}`,
            );
        return { dir: root, branch, offCheckout: false };
    }
    if (refExists(root, `refs/heads/${DEVELOP_BRANCH}`) && branch !== DEVELOP_BRANCH)
        throw new ToliError(
            `refusing: toli's checkout is on "${branch}"; toli's own work lands on ${DEVELOP_BRANCH} ` +
                `(git -C ${root} switch ${DEVELOP_BRANCH}); if your brief names "${branch}" as this work's branch, pass --branch ${branch}`,
        );
    return { dir: root, branch, offCheckout: false };
}

/**
 * The checkout to commit in. `toli` (when no registered project has that name) is toli's own checkout, committing
 * on `develop` when it exists. `--branch <b>` (`named`) commits on `<b>` whatever the working branch or strategy: in
 * the checkout when it is on `<b>`, else onto that local branch from a private index (requireOffCheckout), except a
 * project's default branch unless its mode is `commit`, and except a branch other than the task's own from a task's
 * per-task workspace (one task per branch). Without it, per-task strategies commit only on the task's own branch, in
 * its workspace (`--task`, or run from inside the task's worktree), or in the clone for a task recorded there (pinned
 * with `workspace prepare --same-branch`) or for the running task (`--task` or TOLI_TASK) whose branch the clone is
 * on; a branch matching the project's declared release-branch patterns is accepted too; same-branch work keeps the
 * fixed-branch check on the clone. A detached HEAD is refused unless `--branch` names a branch to commit onto.
 */
export function commitTarget(name: string, taskId: string | undefined, named: string | undefined): CommitTarget {
    const root = toliSelfCheckout(name);
    if (root !== null) return selfCommitTarget(root, named);
    const target = workDir(name, taskId);
    const project = findProject(name);
    const actual = currentBranch(target.dir);
    if (named !== undefined) {
        requireValidBranchName(named);
        if (target.branch !== null) requireOneTaskBranch(target.task?.id ?? "the task", target.branch, named);
        requireTaskBranch(target);
        const offCheckout = actual !== named;
        if (offCheckout) requireOffCheckout(target.dir, named);
        requireNotDefaultBranch(project, target.dir, named);
        return { dir: target.dir, branch: named, offCheckout };
    }
    if (target.branch !== null) {
        requireTaskBranch(target);
        return { dir: target.dir, branch: target.branch, offCheckout: false };
    }
    if (actual === null)
        throw new ToliError(
            `refusing: ${target.dir} is on a detached HEAD, where a commit moves no branch: switch to the branch this ` +
                `work belongs on (git -C ${target.dir} switch <b>, only with a clean tree), then pass --branch <b> ` +
                `unless it is ${name}'s working branch`,
        );
    const running = taskId ?? process.env.TOLI_TASK ?? "";
    if (running !== "" && isTaskBranchOf(actual, running, project))
        return { dir: target.dir, branch: actual, offCheckout: false };
    if (isReleaseBranch(actual, project.releaseBranches)) {
        requireNotDefaultBranch(project, target.dir, actual);
        return { dir: target.dir, branch: actual, offCheckout: false };
    }
    if (perTask(project.workspace) && target.task?.workspace?.strategy !== "same-branch")
        throw new ToliError(
            `refusing: ${name} uses ${project.workspace}, so commits go on a task branch: pass --task <T-id> ` +
                `(its workspace is prepared by bin/toli spawn --task or bin/toli workspace prepare <T-id>; ` +
                `a task pinned to the clone, on ${addressName()}'s word, commits there: bin/toli workspace prepare <T-id> --same-branch); ` +
                `if your brief names "${actual}", the branch the clone is on, pass --branch ${actual}`,
        );
    requireWorkingBranch(project, target.dir, actual);
    return { dir: target.dir, branch: actual, offCheckout: false };
}

/**
 * The checkout a `--branch <new> --from <base>` commit reads (the task's workspace for `--task`, else the clone),
 * whatever branch it is on, and the new branch: a valid name, never a project's default branch unless its mode is
 * `commit`, and never from a task's per-task workspace, which follows the task's one branch. toli's own checkout is
 * refused: its work lands on `develop`, or as a `--patch-out` patch on a release install.
 */
export function fromTarget(name: string, taskId: string | undefined, named: string): CommitTarget {
    if (toliSelfCheckout(name) !== null)
        throw new ToliError(
            "--from is for project clones: toli's own work lands on develop (bin/toli commit toli -m ... -- <paths>), " +
                'or on a release install as a patch (bin/toli commit toli --patch-out <file> -m "<message>" -- <paths>)',
        );
    requireValidBranchName(named);
    const target = workDir(name, taskId);
    if (target.branch !== null) requireOneTaskBranch(target.task?.id ?? "the task", target.branch, named);
    const { dir } = target;
    requireNotDefaultBranch(findProject(name), dir, named);
    return { dir, branch: named, offCheckout: false };
}
