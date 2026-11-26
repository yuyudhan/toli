// A task's own branch under a per-task workspace strategy (src/projects/workspace.ts): its name, derived from the
// project's `--task-branch` pattern, and a rename of it in the task's workspace (`git branch -m`, to the project's own
// naming), which toli follows so that `bin/toli commit|push|pr --task` act on one branch and refuse any other; and a
// task worktree a dead jawan left off that branch, which a new dispatch of the task follows or puts back (T684).
import { loadMachine } from "../core/config.ts";
import { currentBranch, git, gitOk } from "../core/git.ts";
import { addressName } from "../core/persona.ts";
import { run, ToliError } from "../core/util.ts";
import type { Task, TaskWorkspace } from "../records/backlog.ts";
import { refExists } from "./base-branch.ts";
import type { Project } from "./projects.ts";
import { DEFAULT_TASK_BRANCH } from "./strategy.ts";

const SLUG_MAX = 40;

/**
 * A task's branch: the project's `taskBranch` pattern (DEFAULT_TASK_BRANCH when unset) with `<project>`,
 * `<machine>` (this machine's name), `<id>` and `<slug>` (of the title) filled in; a valid branch name.
 */
export function taskBranch(task: Pick<Task, "id" | "title">, project: Pick<Project, "name" | "taskBranch">): string {
    const slug =
        task.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, SLUG_MAX)
            .replace(/^-+|-+$/g, "") || "task";
    const parts: Record<string, string> = { project: project.name, machine: loadMachine().name, id: task.id, slug };
    const branch = (project.taskBranch ?? DEFAULT_TASK_BRANCH).replace(
        /<(project|machine|id|slug)>/g,
        (_match, part: string) => parts[part] ?? "",
    );
    if (run(["git", "check-ref-format", "--branch", branch]).code !== 0)
        throw new ToliError(`cannot derive a valid branch name for ${task.id} (got "${branch}")`);
    return branch;
}

/**
 * `recorded`, or the branch `dir` is on when toli can see that it is `recorded` renamed (`git branch -m`, in one step
 * or several): `recorded` no longer exists and the checked-out branch's reflog records a rename from it.
 */
export function followRename(dir: string, recorded: string): string {
    const head = currentBranch(dir);
    if (head === null || head === recorded || refExists(dir, `refs/heads/${recorded}`)) return recorded;
    const log = git(dir, ["reflog", "show", "--format=%gs", `refs/heads/${head}`]);
    const renamed = `Branch: renamed refs/heads/${recorded} to refs/heads/`;
    return log.code === 0 && log.stdout.split("\n").some((line) => line.startsWith(renamed)) ? head : recorded;
}

/** Whether `branch` names task `id` as a whole token (`shop/m1/T375-e2e`, `t375`, never `T3750`). */
export function namesTask(branch: string, id: string): boolean {
    return new RegExp(`(^|[^a-z0-9])${id}($|[^0-9])`, "i").test(branch);
}

/**
 * The workspace of task `id`'s worktree at `path`, registered on `on` (null: a detached HEAD) instead of the task's
 * branch `workspace.branch` (its jawan moved it, then died, and the task is dispatched again): a branch naming the task
 * (a jawan's `<branch>-r2` for a second round) is the task's work now, so it becomes the task's branch; a clean
 * detached HEAD whose commit a branch or remote holds (a verifier checking out the commit it verifies) is switched
 * back to the task's branch. Anything else (another task's branch, uncommitted changes, commits only HEAD holds) is
 * refused, so no work is lost.
 */
export function followMovedWorktree(
    path: string,
    on: string | null,
    workspace: TaskWorkspace,
    id: string,
): TaskWorkspace {
    if (on !== null && namesTask(on, id)) return { ...workspace, branch: on };
    const branch = workspace.branch ?? "";
    const refuse = (why: string): never => {
        throw new ToliError(`${path} is on ${on ?? "a detached HEAD"}, not ${branch}${why}; ask what to do`);
    };
    if (on !== null) return refuse("");
    const changes = gitOk(path, ["status", "--porcelain"]);
    if (changes !== "") return refuse(`, with uncommitted changes:\n${changes}\n`);
    const holders = gitOk(path, [
        "for-each-ref",
        "--contains",
        "HEAD",
        "--count=1",
        "--format=%(refname)",
        "refs/heads",
        "refs/remotes",
    ]);
    if (holders === "") return refuse(", and no branch or remote holds its commit");
    if (!refExists(path, `refs/heads/${branch}`)) return refuse(`, and ${branch} no longer exists`);
    const result = git(path, ["switch", branch]);
    if (result.code !== 0)
        throw new ToliError(`git switch ${branch} failed in ${path}: ${(result.stderr || result.stdout).trim()}`);
    return workspace;
}

/**
 * Refuse to commit, push or open a pull request from a task's workspace on another branch than the task's own
 * (`branch`, from workDir in src/projects/workspace.ts), so commit and push always act on the same branch. `headFlag`
 * (push and pr) adds the other way out: `--head <the branch it is on>`, for a branch that carries the task's commits.
 */
export function requireTaskBranch(
    target: { dir: string; task: Task | null; branch: string | null },
    headFlag = false,
): void {
    if (target.branch === null) return;
    const actual = currentBranch(target.dir);
    if (actual === target.branch) return;
    const id = target.task?.id ?? "the task";
    const flag =
        headFlag && actual !== null
            ? ` To push or open the pull request from "${actual}" instead, name it on both: push --task ${id} --head ` +
              `${actual}, then pr create --task ${id} --head ${actual} (it must carry ${id}'s commits).`
            : "";
    throw new ToliError(
        `refusing: ${target.dir} is on ${actual === null ? "a detached HEAD" : `"${actual}"`}, but ${id}'s branch is ` +
            `"${target.branch}"; commit, push and pr act only on it. Switch back (git -C ${target.dir} switch ` +
            `${target.branch}), or rename the task's branch itself (git -C ${target.dir} branch -m ${target.branch} ` +
            `<name>), which toli follows.${flag} Else ask ${addressName()}.`,
    );
}
