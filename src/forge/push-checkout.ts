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
import { now, ToliError } from "../core/util.ts";
import { checkoutHolder } from "../projects/catch-up-hold.ts";
import { loadProjects } from "../projects/projects.ts";
import { requireTaskBranch } from "../projects/task-branch.ts";
import type { Task } from "../records/backlog.ts";

/**
 * The branch `work.dir` (workDir, src/projects/workspace.ts) has checked out, refusing a detached HEAD or a task's
 * workspace on another branch than the task's own (`work.branch`).
 */
export function requireBranch(
    work: { dir: string; task: Task | null; branch: string | null; why?: string },
    action: string,
): string {
    requireTaskBranch(work, true);
    const branch = currentBranch(work.dir);
    if (branch === null) throw new ToliError(`refusing to ${action}: ${work.dir} is on a detached HEAD`);
    return branch;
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
 * `train` (`--release-train`), one on a `release/*` branch or held by a live jawan (checkoutHolder, the release
 * catch-up's own check; never `ownTask`'s jawan), since the project's pre-push check would run beside that work.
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
    const holder = checkoutHolder(dir, now(), push.ownTask);
    if (holder !== null)
        throw new ToliError(
            `refusing to push ${project}: ${where} is held (${holder}); its pre-push check would run beside that work. ` +
                "Push once it ends, or --release-train from the train itself (a task's own jawan: --task <T-id>)",
        );
}
