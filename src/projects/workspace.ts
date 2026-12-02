// Per-project workspace strategy (R16): where a task's jawans work, prepared before the jawan starts.
//
//   same-branch        the project clone, on the project's branch (no git changes)
//   branch-per-task    the project clone, switched to the task branch (`toli/<machine>/<T-id>-<slug>` unless the
//                      project sets its own `--task-branch` pattern); refused while another active task of the
//                      project holds the clone on a different branch
//   worktree-per-task  `git worktree add projects/.worktrees/<project>/<T-id> -b <task branch> <base>`
//
// Per-task strategies start task branches from the project's `baseBranch` (`project set --base-branch`), else its
// `branch`. One task of a per-task project can be pinned to the clone on the project's branch (`workspace prepare
// T<n> --same-branch`, e.g. a release train on a fixed release branch); it commits there with `--task`.
//
// The prepared workspace is recorded on the task (`workspace` in data/backlog.json), so the verifier, `bin/toli
// commit|push|pr --task` and `bin/toli workspace list|prune` (src/projects/workspace-command.ts) find it again,
// following a rename or re-cut of its task branch (src/projects/task-branch.ts).
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { currentBranch, git, gitOk, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { addressName } from "../core/persona.ts";
import { ToliError, warn, withLock } from "../core/util.ts";
import { loadBacklog, type Task, type TaskWorkspace, updateTask } from "../records/backlog.ts";
import { baseBranch, baseRef, namesTask, refExists } from "./base-branch.ts";
import { isBuiltinProject } from "./builtin.ts";
import { excludeFromIndexing } from "./indexing.ts";
import { findProject, type Project, projectCloneDir } from "./projects.ts";
import { perTask } from "./strategy.ts";
import { followBranch, followMovedWorktree, noteBranchMove, taskBranch } from "./task-branch.ts";
import { LIVE, refuseWhileToggled } from "./workspace-toggle.ts";

/** `git status --porcelain` of a checkout: "" when clean. */
export function dirty(dir: string): string {
    return gitOk(dir, ["status", "--porcelain"]);
}

export function samePath(a: string, b: string): boolean {
    return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
}

/** Worktrees registered in the clone, the main checkout first: path and checked-out branch (null when detached). */
export function gitWorktrees(clone: string): { path: string; branch: string | null }[] {
    const entries: { path: string; branch: string | null }[] = [];
    for (const block of gitOk(clone, ["worktree", "list", "--porcelain"]).split("\n\n")) {
        const path = /^worktree (.+)$/m.exec(block)?.[1];
        if (path === undefined) continue;
        entries.push({ path, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null });
    }
    return entries;
}

/** Live tasks of the project (but `except`) whose recorded workspace is `clone` on a branch other than `branch`. */
export function cloneHolders(project: string, clone: string, branch: string, except?: string): Task[] {
    return loadBacklog().tasks.filter(
        (other) =>
            other.id !== except &&
            other.project === project &&
            LIVE.includes(other.status) &&
            other.workspace !== undefined &&
            samePath(other.workspace.path, clone) &&
            other.workspace.branch !== branch,
    );
}

/** `T1 (active) is using it on <branch>, ...` for cloneHolders' result. */
export function holdersText(holders: Task[]): string {
    return holders
        .map((other) => `${other.id} (${other.status}) is using it on ${other.workspace?.branch ?? "its branch"}`)
        .join(", ");
}

function prepareBranch(project: Project, task: Task, clone: string): TaskWorkspace {
    const base = task.workspace?.base ?? baseBranch(project, clone);
    const recorded = task.workspace?.branch;
    const branch = recorded ? followBranch(clone, recorded, task, project).branch : taskBranch(task, project);
    const workspace: TaskWorkspace = { strategy: "branch-per-task", path: clone, branch, base };
    const head = currentBranch(clone);
    if (head === branch) return workspace;
    const holders = cloneHolders(project.name, clone, branch, task.id);
    if (holders.length > 0)
        throw new ToliError(
            `refusing to switch projects/${project.name} to ${branch}: ${holdersText(holders)}. ` +
                `Wait for that task to land, or let parallel tasks share the clone: ` +
                `bin/toli project set ${project.name} --workspace same-branch (on ${addressName()}'s word).`,
        );
    const changes = dirty(clone);
    if (changes !== "")
        throw new ToliError(
            `refusing to switch projects/${project.name} to ${branch}: the clone has uncommitted changes that would ` +
                `move with it:\n${changes}\nLand or ask about them first; never stash or discard them.`,
        );
    const result = refExists(clone, `refs/heads/${branch}`)
        ? git(clone, ["switch", branch])
        : git(clone, ["switch", "--no-track", "-c", branch, baseRef(clone, base)]);
    if (result.code !== 0)
        throw new ToliError(`git switch ${branch} failed in ${clone}: ${(result.stderr || result.stdout).trim()}`);
    return workspace;
}

function prepareWorktree(project: Project, task: Task, clone: string): TaskWorkspace {
    const base = task.workspace?.base ?? baseBranch(project, clone);
    const path = paths.taskWorktree(project.name, task.id);
    const recorded = task.workspace?.branch;
    const branch = recorded
        ? existsSync(path)
            ? followBranch(path, recorded, task, project).branch
            : recorded
        : taskBranch(task, project);
    const workspace: TaskWorkspace = { strategy: "worktree-per-task", path, branch, base };
    if (existsSync(path)) {
        const registered = gitWorktrees(clone).find((entry) => samePath(entry.path, path));
        if (registered === undefined)
            throw new ToliError(
                `${path} exists but is not a worktree of projects/${project.name}; move it aside first`,
            );
        return registered.branch === branch
            ? workspace
            : followMovedWorktree(path, registered.branch, workspace, task.id);
    }
    mkdirSync(dirname(path), { recursive: true });
    // The folder holding the project's worktrees sits outside every checkout, so marking it keeps git status clean.
    excludeFromIndexing(dirname(path));
    const result = refExists(clone, `refs/heads/${branch}`)
        ? git(clone, ["worktree", "add", path, branch])
        : git(clone, ["worktree", "add", "--no-track", "-b", branch, path, baseRef(clone, base)]);
    if (result.code !== 0)
        throw new ToliError(`git worktree add ${path} failed: ${(result.stderr || result.stdout).trim()}`);
    return workspace;
}

/**
 * The per-task branch recorded on `task`, after followBranch; a followed rename or re-cut is recorded on the task (its
 * branch, and a note naming the old and new branch) and said on stderr.
 */
function followRecorded(project: Project, task: Task, workspace: TaskWorkspace) {
    if (workspace.branch === null) return null;
    const recorded = workspace.branch;
    const followed = followBranch(workspace.path, recorded, task, project);
    const { branch, how } = followed;
    if (how !== null) {
        withLock(workspaceLock(project.name), () =>
            updateTask(task.id, (entry) => {
                if (entry.workspace?.branch !== recorded) return;
                noteBranchMove(entry, branch, how);
                entry.workspace.branch = branch;
            }),
        );
        warn(`toli: ${task.id}'s branch is now "${branch}" (${how} from "${recorded}"); recorded on the task`);
    }
    return followed;
}

/**
 * The clone as the workspace of a live task that has none recorded (dispatched before its project moved to a per-task
 * strategy) while the clone is checked out on a branch naming the task and no other live task records the clone: its
 * work is there, so it lands from there. Null otherwise.
 */
function cloneOfLiveTask(project: Project, task: Task, clone: string): TaskWorkspace | null {
    if (task.workspace !== undefined || !LIVE.includes(task.status) || !perTask(project.workspace)) return null;
    const head = currentBranch(clone);
    if (head === null || !namesTask(head, task.id)) return null;
    if (cloneHolders(project.name, clone, head, task.id).length > 0) return null;
    return { strategy: "branch-per-task", path: clone, branch: head, base: baseBranch(project, clone) };
}

/** Commits reachable from `head` but from neither the local nor the origin `base` branch; null without either ref. */
export function unmergedCount(clone: string, head: string, base: string): number | null {
    const bases = [`refs/heads/${base}`, `refs/remotes/origin/${base}`].filter((ref) => refExists(clone, ref));
    if (bases.length === 0) return null;
    const counted = git(clone, ["rev-list", "--count", head, "--not", ...bases]);
    return counted.code === 0 ? Number(counted.stdout.trim()) : null;
}

/**
 * The task's own work in its recorded workspace that a reset would leave behind, or null when there is none: commits
 * on its task branch that its base lacks, or uncommitted files in its task branch or worktree. A same-branch record
 * has no branch of its own and the reset never touches the clone, so it holds none.
 */
function recordedWork(clone: string, recorded: TaskWorkspace): string | null {
    if (!perTask(recorded.strategy) || recorded.branch === null) return null;
    if (refExists(clone, `refs/heads/${recorded.branch}`)) {
        const commits =
            recorded.base === null ? null : unmergedCount(clone, `refs/heads/${recorded.branch}`, recorded.base);
        if (commits === null)
            return `${recorded.branch} has no ${recorded.base ?? "recorded base"} ref to compare with`;
        if (commits > 0)
            return `${commits} commit${commits === 1 ? "" : "s"} on ${recorded.branch} not on ${recorded.base}`;
    }
    const onBranch = existsSync(recorded.path) && currentBranch(recorded.path) === recorded.branch;
    if (onBranch && dirty(recorded.path) !== "") return `uncommitted changes in ${recorded.path}`;
    return null;
}

/**
 * Under the project's workspace lock: forget the task's recorded workspace, refused while it holds the task's own work
 * or while its task worktree still exists, clean or dirty (T3885): only `workspace prune` removes a task worktree, once
 * its task is finished.
 */
function forgetRecorded(project: Project, task: Task, clone: string, recorded: TaskWorkspace): void {
    if (recorded.strategy === "worktree-per-task" && existsSync(recorded.path))
        throw new ToliError(
            `refusing to move ${task.id} off its worktree-per-task workspace: its worktree ${recorded.path} exists ` +
                `and toli never removes an unfinished task's worktree. Land its work from there ` +
                `(bin/toli commit|push ${project.name} --task ${task.id}); bin/toli workspace prune removes it once ` +
                `${task.id} is done, or ask ${addressName()}.`,
        );
    const work = recordedWork(clone, recorded);
    if (work !== null)
        throw new ToliError(
            `refusing to move ${task.id} off its ${recorded.strategy} workspace: ${work}. Land that work from there ` +
                `(bin/toli commit|push ${project.name} --task ${task.id}) or ask ${addressName()}.`,
        );
    updateTask(task.id, (entry) => {
        delete entry.workspace;
    });
    delete task.workspace;
}

/** Under the project's workspace lock: forget the task's recorded workspace once nothing of its own is left there. */
function resetRecorded(project: Project, task: Task, clone: string): void {
    const recorded = task.workspace;
    if (recorded === undefined) return;
    if (recorded.strategy === project.workspace && recorded.pinned !== true)
        throw new ToliError(`nothing to reset: ${task.id}'s workspace is already ${recorded.strategy}`);
    forgetRecorded(project, task, clone, recorded);
}

/**
 * Under the project's workspace lock: pin the task to the clone on the project's branch, after forgetting a per-task
 * workspace that holds none of its own work. No toggle check: the user asked for the clone by name.
 */
function pinSameBranch(project: Project, task: Task, clone: string): TaskWorkspace {
    const recorded = task.workspace;
    if (recorded !== undefined && recorded.strategy !== "same-branch") forgetRecorded(project, task, clone, recorded);
    return {
        strategy: "same-branch",
        path: clone,
        branch: project.branch ?? currentBranch(clone),
        base: null,
        pinned: true,
    };
}

/**
 * Which workspace prepareWorkspace gives `task`, decided without touching anything: the one recorded (`kept`: a live
 * task prepared under another strategy keeps it), the clone pinned on the project's branch, the clone a live task's
 * work is already on, or a new one per the project's strategy.
 */
type WorkspaceChoice =
    | { kind: "kept" | "ready"; workspace: TaskWorkspace }
    | { kind: "pinned" | "branch-per-task" | "worktree-per-task" | "same-branch" };

function chooseWorkspace(project: Project, task: Task, clone: string, pinned: boolean): WorkspaceChoice {
    const recorded = task.workspace;
    if (
        !pinned &&
        recorded !== undefined &&
        recorded.strategy !== project.workspace &&
        LIVE.includes(task.status) &&
        existsSync(recorded.path)
    )
        return { kind: "kept", workspace: recorded };
    if (pinned) return { kind: "pinned" };
    const live = cloneOfLiveTask(project, task, clone);
    return live === null ? { kind: project.workspace } : { kind: "ready", workspace: live };
}

/**
 * Where a jawan of task `taskId` would work once prepareWorkspace ran, without preparing anything: `spawn` asks its
 * release-tag claim (src/jawans/tag-owner.ts) here first, so a refused spawn never switched the shared clone.
 */
export function plannedWorkspacePath(taskId: string): string {
    const id = taskId.toUpperCase();
    const task = loadBacklog().tasks.find((entry) => entry.id === id);
    if (!task) throw new ToliError(`unknown task "${taskId}" (see \`bin/toli task list\`)`);
    const project = findProject(task.project);
    const clone = projectCloneDir(task.project);
    const choice = chooseWorkspace(project, task, clone, task.workspace?.pinned === true);
    if (choice.kind === "kept" || choice.kind === "ready") return choice.workspace.path;
    return choice.kind === "worktree-per-task" ? paths.taskWorktree(project.name, task.id) : clone;
}

/**
 * Prepare (idempotently) and record the workspace of a task per its project's strategy; returns where its jawans
 * work. Serialized per project, with `project set --workspace` too (src/projects/set.ts), so a strategy switch never
 * lands in the middle of a prepare and two spawns cannot both switch the shared clone. A live task prepared under
 * another strategy keeps the workspace it has (its work, maybe uncommitted, is there): switching a project's strategy
 * applies to tasks prepared afterwards. `reset` re-derives it from the current strategy instead (dropping a pin),
 * refused while the recorded workspace holds the task's own commits or uncommitted changes. `sameBranch` pins the task
 * to the clone on the project's branch whatever the strategy; a pinned task is prepared there until `reset`.
 */
export function prepareWorkspace(
    taskId: string,
    options: { reset?: boolean; sameBranch?: boolean } = {},
): TaskWorkspace {
    const id = taskId.toUpperCase();
    const found = loadBacklog().tasks.find((entry) => entry.id === id);
    if (!found) throw new ToliError(`unknown task "${taskId}" (see \`bin/toli task list\`)`);
    if (isBuiltinProject(found.project))
        throw new ToliError(
            `${found.id} belongs to the built-in toli project: its jawans work in place in toli's checkout, with no workspace to prepare`,
        );
    if (options.reset === true && options.sameBranch === true)
        throw new ToliError("--same-branch and --reset go separately: --reset drops a pin, --same-branch sets one");
    const clone = projectCloneDir(found.project);
    return withLock(workspaceLock(found.project), () => {
        const project = findProject(found.project);
        const task = loadBacklog().tasks.find((entry) => entry.id === id) ?? found;
        if (options.reset === true) {
            refuseWhileToggled(project, task.id);
            resetRecorded(project, task, clone);
        }
        const pinned = options.sameBranch === true || task.workspace?.pinned === true;
        const choice = chooseWorkspace(project, task, clone, pinned);
        if (choice.kind === "kept") return choice.workspace;
        if (!pinned) refuseWhileToggled(project, task.id);
        const workspace: TaskWorkspace =
            choice.kind === "ready"
                ? choice.workspace
                : choice.kind === "pinned"
                  ? pinSameBranch(project, task, clone)
                  : choice.kind === "branch-per-task"
                    ? prepareBranch(project, task, clone)
                    : choice.kind === "worktree-per-task"
                      ? prepareWorktree(project, task, clone)
                      : {
                            strategy: "same-branch",
                            path: clone,
                            branch: project.branch ?? currentBranch(clone),
                            base: null,
                        };
        updateTask(id, (entry) => {
            noteBranchMove(entry, workspace.branch, "followed by workspace prepare");
            entry.workspace = workspace;
        });
        return workspace;
    });
}

/** The lock serializing everything that prepares or switches the project's workspaces. */
export function workspaceLock(project: string): string {
    return paths.lock(`workspace-${project}`);
}

/** The task id of the project's task worktree that contains `cwd`, or null outside every task worktree. */
function taskFromCwd(project: string, cwd: string): string | null {
    const root = paths.worktreesDir(project);
    if (!existsSync(root) || !existsSync(cwd)) return null;
    const inside = relative(realpathSync(root), realpathSync(cwd));
    if (inside === "" || inside.startsWith("..") || inside.startsWith(sep)) return null;
    return inside.split(sep)[0] ?? null;
}

/**
 * The checkout `bin/toli commit|push|pr` acts on: the workspace of `--task` (or of the task worktree `cwd` is in),
 * else the project clone. `branch`: the branch the checkout must be on (requireTaskBranch), when the task's per-task
 * workspace names one, following a rename or re-cut of it; `why`: why toli did not follow the checkout's branch.
 */
export function workDir(
    projectName: string,
    taskId: string | undefined,
    cwd: string = process.cwd(),
): { dir: string; task: Task | null; branch: string | null; why?: string } {
    const project = findProject(projectName);
    const id = taskId?.toUpperCase() ?? taskFromCwd(project.name, resolve(cwd));
    if (id === null) return { dir: projectCloneDir(project.name), task: null, branch: null };
    const task = loadBacklog().tasks.find((entry) => entry.id === id);
    if (!task) throw new ToliError(`unknown task "${id}" (see \`bin/toli task list\`)`);
    if (task.project !== project.name)
        throw new ToliError(`${task.id} belongs to project ${task.project}, not ${project.name}`);
    if (task.workspace === undefined) {
        const adopted = adoptClone(project, task.id);
        if (adopted === null) return { dir: projectCloneDir(project.name), task, branch: null };
        return { dir: adopted.path, task, branch: perTask(adopted.strategy) ? adopted.branch : null };
    }
    if (!isGitRepo(task.workspace.path))
        throw new ToliError(
            `${task.id}'s workspace ${task.workspace.path} is gone (bin/toli workspace prepare ${task.id})`,
        );
    const followed = perTask(task.workspace.strategy) ? followRecorded(project, task, task.workspace) : null;
    const why = followed?.why ?? null;
    return { dir: task.workspace.path, task, branch: followed?.branch ?? null, ...(why === null ? {} : { why }) };
}

/** Record the clone as the workspace of live task `id` when cloneOfLiveTask says its work is there; null otherwise. */
function adoptClone(project: Project, id: string): TaskWorkspace | null {
    const clone = projectCloneDir(project.name);
    return withLock(workspaceLock(project.name), () => {
        const task = loadBacklog().tasks.find((entry) => entry.id === id);
        if (task === undefined) return null;
        if (task.workspace !== undefined) return task.workspace;
        const adopted = cloneOfLiveTask(project, task, clone);
        if (adopted !== null)
            updateTask(id, (entry) => {
                entry.workspace = adopted;
            });
        return adopted;
    });
}
