// A task's own branch under a per-task workspace strategy (src/projects/workspace.ts): its name, derived from the
// project's `--task-branch` pattern, and a rename (`git branch -m`) or re-cut (`git switch -c`, the old branch deleted
// after) of it in the task's workspace, to the project's own naming, which toli follows so that `bin/toli
// commit|push|pr --task` act on one branch and refuse any other (docs/projects.md "Workspace strategy"); a branch
// adopted on purpose (`workspace prepare --adopt-branch`, the old one kept); and a task worktree a dead jawan left off
// that branch, which a new dispatch of the task follows or puts back (T684).
import { loadMachine } from "../core/config.ts";
import { currentBranch, git, gitOk } from "../core/git.ts";
import { addressName } from "../core/persona.ts";
import { now, run, ToliError } from "../core/util.ts";
import { loadBacklog, type Task, type TaskWorkspace } from "../records/backlog.ts";
import { namesTask, refExists } from "./base-branch.ts";
import type { Project } from "./projects.ts";
import { DEFAULT_TASK_BRANCH } from "./strategy.ts";

const SLUG_MAX = 40;

/** The branch commit, push and pr act on; how it was followed from the recorded one; why toli did not follow. */
export type FollowedBranch = { branch: string; how: "renamed" | "re-cut" | null; why: string | null };

/**
 * Note on task `entry` that its branch moves to `to` (`how`: renamed, re-cut, or the command that moved it) when it
 * had another one recorded, so no rename or re-cut switches a task's branch without a trace (T1063).
 */
export function noteBranchMove(entry: Task, to: string | null, how: string): void {
    const from = entry.workspace?.branch ?? null;
    if (from !== null && to !== null && from !== to)
        entry.notes.push(`branch "${from}" -> "${to}" (${how}, ${now().toISOString()})`);
}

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

/** Whether `head`'s reflog records renaming `recorded` to it (`git branch -m`, in one step or several). */
function renamedFrom(dir: string, head: string, recorded: string): boolean {
    const log = git(dir, ["reflog", "show", "--format=%gs", `refs/heads/${head}`]);
    const renamed = `Branch: renamed refs/heads/${recorded} to refs/heads/`;
    return log.code === 0 && log.stdout.split("\n").some((line) => line.startsWith(renamed));
}

/**
 * Why `head` is not a re-cut of `recorded` (null when it is): the workspace's HEAD reflog must record moving from
 * `recorded` to `head` (`git switch -c`), and `head` must share history with `base` and carry every commit `recorded`
 * had at that move, merged or cherry-picked.
 */
function notRecut(dir: string, head: string, recorded: string, base: string | null): string | null {
    const log = git(dir, ["reflog", "show", "--format=%H %gs", "HEAD"]);
    const entries = log.code === 0 ? log.stdout.split("\n") : [];
    const moved = entries.findIndex((line) => line.endsWith(` checkout: moving from ${recorded} to ${head}`));
    const tip = moved === -1 ? undefined : entries[moved + 1]?.split(" ")[0];
    if (tip === undefined || tip === "")
        return `"${head}" is neither a rename of ${recorded} (git branch -m) nor cut from it in this workspace (git switch -c)`;
    const apart = apartFromBase(dir, head, base);
    if (apart !== null) return apart;
    const cherry = git(dir, ["cherry", `refs/heads/${head}`, tip]);
    if (cherry.code !== 0 || cherry.stdout.split("\n").some((line) => line.startsWith("+")))
        return `"${head}" does not carry ${recorded}'s commits (its tip ${tip.slice(0, 12)} when it was re-cut), merged or cherry-picked`;
    return null;
}

/** Why `head` shares no history with the task's base `base` (null when it does, or no ref of the base is known). */
function apartFromBase(dir: string, head: string, base: string | null): string | null {
    const bases = base === null ? [] : [`refs/remotes/origin/${base}`, `refs/heads/${base}`];
    const known = bases.filter((ref) => refExists(dir, ref));
    if (known.length > 0 && !known.some((ref) => git(dir, ["merge-base", `refs/heads/${head}`, ref]).code === 0))
        return `"${head}" shares no history with ${base}`;
    return null;
}

/** Why `head` belongs to someone else: another task of the project records it, or another worktree has it out. */
function heldElsewhere(dir: string, head: string, task: Task): string | null {
    const owner = loadBacklog().tasks.find(
        (other) =>
            other.id !== task.id &&
            other.project === task.project &&
            other.status !== "done" &&
            other.status !== "dropped" &&
            other.workspace?.branch === head,
    );
    if (owner !== undefined) return `"${head}" is ${owner.id}'s branch`;
    const checkedOut = gitOk(dir, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line === `branch refs/heads/${head}`).length;
    return checkedOut > 1 ? `"${head}" is checked out in another worktree` : null;
}

/**
 * Why `head` can never be task `task`'s branch (null when it can): the task's base branch, the project's working
 * branch or origin's default branch, or held elsewhere (heldElsewhere).
 */
function foreignBranch(
    dir: string,
    head: string,
    task: Task,
    project: Pick<Project, "branch" | "baseBranch">,
): string | null {
    const originHead = git(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const fixed = [
        task.workspace?.base ?? null,
        project.branch,
        project.baseBranch,
        originHead.stdout.trim().replace(/^origin\//, ""),
    ];
    if (fixed.includes(head))
        return `"${head}" is the project's base or working branch, which task work never commits on`;
    return heldElsewhere(dir, head, task);
}

/**
 * The branch task `task`'s per-task workspace `dir` acts on, recorded as `recorded`. toli follows the branch the
 * workspace is actually on when it is `recorded` renamed or re-cut; it is unrelated, and toli keeps `recorded` (and
 * says why), when it is: a detached HEAD; a second branch while `recorded` still exists; the task's base branch, the
 * project's working branch or origin's default branch; another live task's branch or one checked out in another
 * worktree; neither a rename of `recorded` nor cut from it in this workspace; history apart from the base; or a cut
 * that drops commits `recorded` had.
 */
export function followBranch(
    dir: string,
    recorded: string,
    task: Task,
    project: Pick<Project, "branch" | "baseBranch">,
): FollowedBranch {
    const head = currentBranch(dir);
    if (head === recorded) return { branch: recorded, how: null, why: null };
    const stay = (why: string): FollowedBranch => ({ branch: recorded, how: null, why });
    if (head === null) return stay("a detached HEAD is no branch to commit on");
    if (refExists(dir, `refs/heads/${recorded}`))
        return stay(
            `"${recorded}" still exists, so "${head}" is a second branch beside it, not a rename or re-cut of it: ` +
                "one task per branch",
        );
    const foreign = foreignBranch(dir, head, task, project);
    if (foreign !== null) return stay(foreign);
    if (renamedFrom(dir, head, recorded)) return { branch: head, how: "renamed", why: null };
    const why = notRecut(dir, head, recorded, task.workspace?.base ?? null);
    return why === null ? { branch: head, how: "re-cut", why: null } : stay(why);
}

/**
 * Why per-task workspace `dir` of task `task` cannot adopt branch `name` as the task's branch (null when it can):
 * `name` must exist and be checked out there, and pass followBranch's checks for any branch but the two a rename or
 * re-cut needs: an adopted branch may sit beside the recorded one, and may drop commits it had (a re-cut that leaves
 * out commits landed elsewhere, on purpose).
 */
export function notAdoptable(
    dir: string,
    name: string,
    task: Task,
    project: Pick<Project, "branch" | "baseBranch">,
): string | null {
    if (!refExists(dir, `refs/heads/${name}`)) return `no branch "${name}" exists in ${dir}`;
    const head = currentBranch(dir);
    if (head !== name)
        return (
            `the workspace is on ${head === null ? "a detached HEAD" : `"${head}"`}, not "${name}": switch to it ` +
            `first (git -C ${dir} switch ${name})`
        );
    return foreignBranch(dir, name, task, project) ?? apartFromBase(dir, name, task.workspace?.base ?? null);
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
 * A later round that starts over without the task's commits is pointed at `workspace prepare --drop-commits`, and a
 * branch the workspace is on that should be the task's now (a re-cut that keeps the old branch or drops commits on
 * purpose) at `workspace prepare --adopt-branch`.
 */
export function requireTaskBranch(
    target: { dir: string; task: Task | null; branch: string | null; why?: string },
    headFlag = false,
): void {
    if (target.branch === null) return;
    const actual = currentBranch(target.dir);
    if (actual === target.branch) return;
    const id = target.task?.id ?? "the task";
    const why = target.why ? ` and toli does not follow it there: ${target.why}` : "";
    const flag =
        headFlag && actual !== null
            ? ` To push or open the pull request from "${actual}" instead, name it on both: push --task ${id} --head ` +
              `${actual}, then pr create --task ${id} --head ${actual} (it must carry ${id}'s commits).`
            : "";
    const fresh =
        target.task === null
            ? ""
            : ` A later round that starts over on another base without ${id}'s commits gets a new branch of its own, ` +
              `"${target.branch}" kept: switch back, then bin/toli workspace prepare ${id} --rebase-to <base branch> ` +
              "--new-branch --drop-commits.";
    const adopt =
        target.task === null || actual === null
            ? ""
            : ` If "${actual}" is ${id}'s branch now on purpose (a re-cut that keeps "${target.branch}" or leaves ` +
              `out commits landed elsewhere), record it: bin/toli workspace prepare ${id} --adopt-branch ${actual}.`;
    throw new ToliError(
        `refusing: ${target.dir} is on ${actual === null ? "a detached HEAD" : `"${actual}"`}, but ${id}'s branch is ` +
            `"${target.branch}"${why}; commit, push and pr act only on it. Switch back (git -C ${target.dir} switch ` +
            `${target.branch}), then keep it, rename it (git -C ${target.dir} branch -m <name>) or re-cut it ` +
            `(git -C ${target.dir} switch -c <name>, then git -C ${target.dir} branch -d ${target.branch}); toli ` +
            `follows a rename or re-cut.${flag}${fresh}${adopt} Else ask ${addressName()}.`,
    );
}
