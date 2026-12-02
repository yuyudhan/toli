// Which checkout `bin/toli push` may push from, and on whose word, decided before any hook or gate runs. A task's
// workspace must be on the task's own branch, the one `bin/toli commit` commits on (requireTaskBranch). `--branch <b>`:
// the checkout must be on that branch (the release catch-up's push lines name it). A release train's checkout (T2232):
// a push whose pre-push hook runs the project's full check where a release train works holds the train up for hours,
// so a checkout on a `release/*` branch, or one a live jawan holds, is refused unless the train itself pushes
// (`--release-train`).
import { relative } from "node:path";
import { currentBranch, git, headSha, resolveSha } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { addressName } from "../core/persona.ts";
import { now, ToliError, warn } from "../core/util.ts";
import { namesTask, refExists } from "../projects/base-branch.ts";
import { checkoutHolder } from "../projects/catch-up-hold.ts";
import { findProject, loadProjects } from "../projects/projects.ts";
import { requireTaskBranch } from "../projects/task-branch.ts";
import { loadBacklog, type Task } from "../records/backlog.ts";

/**
 * The branch `work.dir` (workDir, src/projects/workspace.ts) has checked out, refusing a detached HEAD or a task's
 * workspace on another branch than the task's own (`work.branch`).
 */
function requireBranch(
    work: { dir: string; task: Task | null; branch: string | null; why?: string },
    action: string,
): string {
    requireTaskBranch(work, true);
    const branch = currentBranch(work.dir);
    if (branch === null) throw new ToliError(`refusing to ${action}: ${work.dir} is on a detached HEAD`);
    return branch;
}

/**
 * The branch `bin/toli push` and `pr create`/`pr status` act on without `--head` (T4221): requireBranch's, except in a
 * task's own workspace whose HEAD carries commits its base lacks and is also the tip of another branch (the project's
 * own name for the work, `git branch wf/<key>` beside the task branch): that one branch is the work's, and is used,
 * said on stderr with the flag that sends the task branch instead. Several such branches are refused, each named with
 * the flag that picks it. Never one that is the base, the project's working branch or origin's default, nor another
 * task's branch (recorded on it or naming it).
 */
export function workBranch(
    work: { dir: string; task: Task | null; branch: string | null; why?: string },
    action: string,
): string {
    const branch = requireBranch(work, action);
    const task = work.task;
    if (task === null || work.branch === null) return branch;
    const base = task.workspace?.base ?? null;
    const atHead = headSha(work.dir);
    const bases = base === null ? [] : [`refs/remotes/origin/${base}`, `refs/heads/${base}`];
    if (
        bases.some(
            (ref) => refExists(work.dir, ref) && git(work.dir, ["merge-base", "--is-ancestor", atHead, ref]).code === 0,
        )
    )
        return branch;
    const project = findProject(task.project);
    const originHead = git(work.dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const fixed = new Set([
        branch,
        base,
        project.branch,
        project.baseBranch,
        originHead.stdout.trim().replace(/^origin\//, ""),
    ]);
    const others = loadBacklog().tasks.filter((other) => other.id !== task.id && other.project === task.project);
    const listed = git(work.dir, ["for-each-ref", "--points-at", atHead, "--format=%(refname)", "refs/heads"]);
    const candidates = listed.stdout
        .split("\n")
        .filter((ref) => ref.startsWith("refs/heads/"))
        .map((ref) => ref.slice("refs/heads/".length))
        .filter(
            (name) =>
                !fixed.has(name) &&
                !others.some((other) => other.workspace?.branch === name || namesTask(name, other.id)),
        );
    const [only] = candidates;
    if (only === undefined) return branch;
    if (candidates.length > 1)
        throw new ToliError(
            `refusing to ${action}: ${work.dir}'s HEAD ${atHead.slice(0, 12)} on ${task.id}'s branch ${branch} is also ` +
                `the tip of ${candidates.join(", ")}; name the branch the work is on: ` +
                [...candidates, branch].map((name) => `--head ${name}`).join(" or "),
        );
    warn(
        `toli: ${only} is at ${task.id}'s HEAD ${atHead.slice(0, 12)} beside its branch ${branch}: acting on ${only} ` +
            `(--head ${branch} acts on the task branch instead)`,
    );
    return only;
}

/**
 * `--head <branch>` with `--task`: refuse unless `head` is a branch the task's worktree commits are on, so push and
 * `pr create` can name one branch (the project's own naming) whatever the worktree's recorded branch is. A pull request
 * carries `head` when the worktree's HEAD is in its history (`exact` false; origin's copy counts when there is no local
 * one); a push pins the gated HEAD, so it needs `head` to be exactly that commit (`exact`).
 */
export function requireTaskHead(
    work: { dir: string; task: Task | null },
    head: string,
    action: string,
    exact: boolean,
): void {
    const id = work.task?.id ?? "the task";
    const tip =
        resolveSha(work.dir, `refs/heads/${head}`) ??
        (exact ? null : resolveSha(work.dir, `refs/remotes/origin/${head}`));
    if (tip === null)
        throw new ToliError(
            `refusing to ${action}: --head ${head} is not a branch ${id}'s worktree ${work.dir} has${exact ? "" : " or origin has"}`,
        );
    const at = headSha(work.dir);
    if (tip === at || (!exact && git(work.dir, ["merge-base", "--is-ancestor", at, tip]).code === 0)) return;
    throw new ToliError(
        `refusing to ${action}: --head ${head} does not carry ${id}'s commits: the worktree ${work.dir} is at ` +
            `${at.slice(0, 12)} and ${head} is at ${tip.slice(0, 12)}${exact ? ", not that commit" : ", which does not contain it"}. ` +
            `Use a branch the task's commits are on (git -C ${work.dir} branch <name> to put one there), or omit --head`,
    );
}

/**
 * Hard rule 1: refuse a push that carries neither the user's `--word` nor the project's standing push grant on this
 * machine (`bin/toli project set <p> --standing-push yes`, kept in this machine's project entry).
 */
export function requirePushAuthority(project: string, word: string | null): void {
    if (word !== null) return;
    if (loadProjects().find((entry) => entry.name === project)?.standing?.push === true) return;
    const user = addressName();
    throw new ToliError(
        `refusing to push ${project}: no --word and no standing push grant for ${project} on this machine. ` +
            `Pass --word "<${user}'s word>" quoting ${user}'s word for this push, or have ${user} grant it with ` +
            `\`bin/toli project set ${project} --standing-push yes\``,
    );
}

/** A release train's branch, `release/<version>` (src/fleet/releases.ts reads one as a cut in progress). */
const RELEASE_BRANCH = /^release\//;

/**
 * Refuse a push of `project` from `dir`, on `branch`: one on another branch than `expected` (`--branch`), and unless
 * `train` (`--release-train`), one on a `release/*` branch or held by a live jawan or another running push
 * (checkoutHolder, the release catch-up's own check; never `ownTask`'s jawan), since the project's pre-push check would
 * run beside that work. A running gate holds the checkout for the catch-up only: it tests the tree a push may attach to
 * (`--gate`) and changes nothing in it.
 */
export function requirePushCheckout(
    project: string,
    dir: string,
    branch: string,
    push: { expected: string | undefined; train: boolean; ownTask: string | null },
): void {
    const where = relative(paths.root(), dir);
    if (push.expected !== undefined && push.expected !== branch)
        throw new ToliError(`refusing: ${where} is on ${branch}, not ${push.expected}; not pushed`);
    if (push.train) return;
    if (RELEASE_BRANCH.test(branch))
        throw new ToliError(
            `refusing to push ${project}: ${where} is on ${branch}, a release train's branch; only the train pushes it (--release-train)`,
        );
    const holder = checkoutHolder(dir, now(), push.ownTask, ["push"]);
    if (holder !== null)
        throw new ToliError(
            `refusing to push ${project}: ${where} is held (${holder}); its pre-push check would run beside that work. ` +
                "Push once it ends, or --release-train from the train itself (a task's own jawan: --task <T-id>)",
        );
}
