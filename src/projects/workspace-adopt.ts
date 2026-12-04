// `workspace prepare <T-id> --adopt-branch <name>` (T5178): a task's per-task branch moved on purpose to one toli does
// not follow by itself (src/projects/task-branch.ts followBranch), a re-cut that keeps the old branch or leaves out
// commits already landed elsewhere, recorded as the task's branch so `bin/toli commit|push|pr --task` act on it.
import { ToliError, withLock } from "../core/util.ts";
import { loadBacklog, type TaskWorkspace, updateTask } from "../records/backlog.ts";
import { findProject } from "./projects.ts";
import { perTask } from "./strategy.ts";
import { notAdoptable, noteBranchMove } from "./task-branch.ts";
import { workspaceLock } from "./workspace.ts";

/**
 * Record branch `name`, which task `taskId`'s per-task workspace is on, as the task's branch (notAdoptable says what
 * it refuses), with a note on the task; the old branch is left alone.
 */
export function adoptBranch(taskId: string, name: string): TaskWorkspace {
    const id = taskId.toUpperCase();
    const found = loadBacklog().tasks.find((entry) => entry.id === id);
    if (!found) throw new ToliError(`unknown task "${taskId}" (see \`bin/toli task list\`)`);
    return withLock(workspaceLock(found.project), () => {
        const task = loadBacklog().tasks.find((entry) => entry.id === id) ?? found;
        const workspace = task.workspace;
        if (workspace === undefined || !perTask(workspace.strategy) || workspace.branch === null)
            throw new ToliError(
                `refusing to adopt "${name}" as ${id}'s branch: ${id} has no per-task workspace with a branch of its ` +
                    `own (bin/toli workspace prepare ${id} first)`,
            );
        if (workspace.branch === name) return workspace;
        const why = notAdoptable(workspace.path, name, task, findProject(task.project));
        if (why !== null) throw new ToliError(`refusing to adopt "${name}" as ${id}'s branch: ${why}`);
        const adopted: TaskWorkspace = { ...workspace, branch: name };
        updateTask(id, (entry) => {
            noteBranchMove(entry, name, "adopted by workspace prepare --adopt-branch");
            entry.workspace = adopted;
        });
        return adopted;
    });
}
