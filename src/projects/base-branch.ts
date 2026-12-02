// The base a per-task strategy's task branches start from (src/projects/workspace.ts): which branch, and which ref of
// it, the local branch or origin's copy fetched first (docs/projects.md "Workspace strategy").
import { currentBranch, git, resolveSha } from "../core/git.ts";
import { ToliError, warn } from "../core/util.ts";
import { loadBacklog } from "../records/backlog.ts";
import type { Project } from "./projects.ts";

export function refExists(dir: string, ref: string): boolean {
    return git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).code === 0;
}

/** Whether `branch` names task `id` as a whole token (`shop/m1/T375-e2e`, `t375`, never `T3750`). */
export function namesTask(branch: string, id: string): boolean {
    return new RegExp(`(^|[^a-z0-9])${id}($|[^0-9])`, "i").test(branch);
}

/**
 * The branch task branches start from and PR/MRs target: the project's `baseBranch`, else its `branch`, else the
 * branch the clone is checked out on, unless that is a task's own branch (one a task records or one naming a task of
 * the project), else origin's default branch.
 */
export function baseBranch(project: Project, clone: string): string {
    if (project.baseBranch) return project.baseBranch;
    if (project.branch) return project.branch;
    const head = currentBranch(clone);
    if (
        head !== null &&
        !loadBacklog().tasks.some(
            (task) => task.project === project.name && (task.workspace?.branch === head || namesTask(head, task.id)),
        )
    )
        return head;
    const base = originDefault(clone);
    if (base !== null) return base;
    throw new ToliError(
        `cannot tell the base branch of ${project.name}: set it with bin/toli project set ${project.name} --base-branch <b>`,
    );
}

/**
 * Origin's default branch: origin/HEAD, asking origin when the clone has no record of it (`git remote set-head
 * --auto`), else `main` or `master` as origin has it, else as the clone has it (no remote); null when none exists.
 */
export function originDefault(clone: string): string | null {
    const originHead = ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"];
    let head = git(clone, originHead);
    if (head.code !== 0 && git(clone, ["remote", "set-head", "origin", "--auto"]).code === 0)
        head = git(clone, originHead);
    if (head.code === 0) return head.stdout.trim().replace(/^origin\//, "");
    for (const prefix of ["refs/remotes/origin/", "refs/heads/"])
        for (const name of ["main", "master"]) if (refExists(clone, `${prefix}${name}`)) return name;
    return null;
}

/**
 * Start point for a new task branch, after fetching origin's base: the local base branch when it is at or ahead of
 * origin's copy (a local catch-up merge not pushed yet counts), origin's copy when the local branch is missing or
 * strictly behind it, and the local branch with a warning when the two have diverged.
 */
export function baseRef(clone: string, base: string): string {
    const fetched = git(clone, ["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    if (fetched.code !== 0)
        warn(
            `warning: git fetch origin ${base} failed in ${clone} (${(fetched.stderr || fetched.stdout).trim()}); the task branch starts from the last fetched base`,
        );
    const localRef = `refs/heads/${base}`;
    const remoteRef = `refs/remotes/origin/${base}`;
    const local = resolveSha(clone, localRef);
    const remote = resolveSha(clone, remoteRef);
    if (local === null && remote === null)
        throw new ToliError(`base branch ${base} exists neither locally nor on origin in ${clone}`);
    if (remote === null) {
        warn(`warning: origin has no ${base} in ${clone}; the task branch starts from the local ${base}`);
        return localRef;
    }
    if (local === null) return remoteRef;
    if (git(clone, ["merge-base", "--is-ancestor", remote, local]).code === 0) return localRef;
    if (git(clone, ["merge-base", "--is-ancestor", local, remote]).code === 0) return remoteRef;
    warn(
        `warning: ${base} ${local.slice(0, 12)} and origin/${base} ${remote.slice(0, 12)} have diverged in ${clone}; the task branch starts from the local ${base}`,
    );
    return localRef;
}
