// `task start <id> [--agent <id>] [--reopen]` and `task wait <id> --on "<what>"`: a task's jawan starts, or the active
// task waits on something. A done or dropped task starts again only with `--reopen` (a follow-up on landed work), noted
// on the task.
import { existsSync } from "node:fs";
import { Args } from "../core/args.ts";
import { paths } from "../core/paths.ts";
import { isValidName, now, out, ToliError } from "../core/util.ts";
import { dispatchingSessionPid } from "../fleet/lead-state.ts";
import { updateRun } from "../jawans/runs.ts";
import { refuseJobTaskWork } from "../jobs/run-guard.ts";
import { onRecordedBranch } from "../projects/catch-up-hold.ts";
import { type TaskWorkspace, updateTask } from "./backlog.ts";
import { isClosed } from "./task-end.ts";
import { holderName } from "./task-guard.ts";
import { describeTask } from "./task-line.ts";

/** The `--agent` value that clears a task's jawan instead of naming one. */
const CLEAR_AGENT = "none";

/**
 * `task start <id> [--agent <id>] [--reopen]`. A `bin/toli spawn` run id started without `--task` (by hand, or by a
 * private helper restarting it) gets the task recorded on its run too, so the run and the task always name each other.
 * `--agent none` clears the task's jawan (CLEAR_AGENT): it names no agent, so nothing reads it as a live subagent.
 * A new jawan drops an earlier run's workspace record the clone has left (`leftClone`). `--reopen` makes a done or
 * dropped task active again for a follow-up, with a note naming who reopened it; without it a closed task is refused,
 * naming the flag.
 */
function start(argv: string[]): void {
    const args = new Args(argv, { values: ["agent"], booleans: ["reopen"] });
    args.maxPositional(1);
    const agent = args.str("agent");
    let reopened: string | undefined;
    const task = updateTask(args.pos(0, "id"), (entry) => {
        // A scheduled run never starts a held task or work that names one (src/jobs/run-guard.ts).
        refuseJobTaskWork(`start ${entry.id}`, [entry.status === "held" ? entry.id : "", entry.title, ...entry.notes]);
        if (isClosed(entry.status)) {
            if (!args.bool("reopen"))
                throw new ToliError(
                    `${entry.id} is ${entry.status}; a follow-up reopens it: bin/toli task start ${entry.id} --reopen`,
                );
            reopened = `reopened from ${entry.status} by ${holderName()} for a follow-up`;
            entry.notes.push(reopened);
            delete entry.doneAt;
        }
        entry.status = "active";
        entry.startedAt ??= now().toISOString();
        if (agent === CLEAR_AGENT) {
            delete entry.agent;
            delete entry.agentSession;
            delete entry.dispatchedAt;
        } else if (agent !== undefined) {
            entry.agent = agent;
            entry.dispatchedAt = now().toISOString();
            delete entry.waitingOn;
            const session = agent.startsWith("j-") ? null : dispatchingSessionPid();
            if (session === null) delete entry.agentSession;
            else entry.agentSession = { agent, pid: session };
            const left = entry.workspace === undefined ? null : leftClone(entry.workspace);
            if (left !== null) {
                delete entry.workspace;
                entry.notes.push(`${agent} starts: ${left}`);
            }
        }
    });
    if (agent !== undefined && agent !== CLEAR_AGENT && isValidName(agent) && existsSync(paths.jawanRecord(agent)))
        updateRun(agent, (run) => {
            run.task ??= task.id;
            run.project ??= task.project;
        });
    out(describeTask(task));
    if (reopened !== undefined) out(`${task.id}: ${reopened}`);
}

/**
 * Why `workspace` is an earlier run's record a new jawan drops (T4046), or null: an unpinned same-branch record (the
 * shared clone, holding no work of its own) whose branch the clone has since left, so it would name a branch nobody
 * works on and hold nothing. A pinned one stays: it is the user's choice for the task, re-derived only by `--reset`.
 */
function leftClone(workspace: TaskWorkspace): string | null {
    if (
        workspace.strategy !== "same-branch" ||
        workspace.pinned === true ||
        onRecordedBranch(workspace.path, workspace)
    )
        return null;
    return `dropped the earlier run's workspace record (${workspace.path} on ${workspace.branch}): the clone has left that branch`;
}

/**
 * `task wait <id> --on "<what>"`: the task waits on `<what>` (no re-dispatch); see Task.waitingOn. A queued or active
 * task becomes active; a held one stays held (its question is still the user's) and carries the wait beside it, so a
 * sweep that records a wait on every open task never trips on one. A done or dropped task is refused, naming the
 * reopen that makes it open again.
 */
function wait(argv: string[]): void {
    const args = new Args(argv, { values: ["on"] });
    args.maxPositional(1);
    const on = args.str("on")?.trim();
    if (!on) throw new ToliError('wait needs --on "<what it waits on>"');
    const task = updateTask(args.pos(0, "id"), (entry) => {
        if (isClosed(entry.status))
            throw new ToliError(
                `${entry.id} is ${entry.status}; only a queued, active or held task can wait: reopen it first with bin/toli task start ${entry.id} --reopen`,
            );
        entry.waitingOn = on;
        if (entry.status === "held") return;
        entry.status = "active";
        entry.startedAt ??= now().toISOString();
    });
    out(describeTask(task));
}

/** Run `task start` or `task wait`; false when `sub` is neither. */
export function startTaskCommand(sub: string, argv: string[]): boolean {
    if (sub === "start") start(argv);
    else if (sub === "wait") wait(argv);
    else return false;
    return true;
}
