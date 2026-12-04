// The lead-facing text for a stale active task (src/records/stale.ts): one line saying how its jawan stopped, and what
// the lead does about it. The digest's Next block, the stale-task wake and the oversight listing show both.
import { now } from "../core/util.ts";
import { agentReportFile } from "./agents.ts";
import { briefPath, type StaleTask } from "./stale.ts";

function ago(at: Date, iso: string): string {
    const minutes = Math.max(0, Math.round((at.getTime() - Date.parse(iso)) / 60_000));
    return minutes < 120 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

/** How the task's jawan ended, for staleLine. */
function howEnded(task: StaleTask, at: Date): string {
    const when = ago(at, task.endedAt ?? "");
    const evidence = task.evidence === null ? "" : ` (${task.evidence})`;
    switch (task.reason) {
        case "none":
            return "no running jawan is recorded on it";
        case "gone":
            return `its run ${task.agent} has no record left (task last changed ${when})`;
        case "session":
            return `its agent ${task.agent} died with its session ${task.session ?? "?"} (dispatched ${when})`;
        case "orphaned":
            return `its agent ${task.agent} died with its lead session (omp pid ${task.session ?? "?"} is gone, no end reported, no live run) since ${when}${evidence}`;
        case "parked":
            return `its agent ${task.agent} is parked in its lead session (omp pid ${task.session ?? "?"}) since ${when}${evidence}`;
        case "silent":
            return task.evidence === null
                ? `its agent ${task.agent} never reported running (dispatched ${when})`
                : `its agent ${task.agent} has not reported running since ${when}${evidence}`;
        default:
            return `its run ${task.agent} ended ${when}${evidence}${task.otherLive === undefined ? "" : `; its last run worked on ${task.otherLive.task}, which has live run ${task.otherLive.run}`}`;
    }
}

/**
 * Whether the task's native subagent ended with its own end report while the task stayed active: it finished, so toli
 * never re-dispatches it (T5090); its lead closes the task or re-dispatches it.
 */
export function jawanFinished(task: StaleTask): boolean {
    return task.reason === "ended" && task.agent !== null && task.evidence === agentReportFile(task.agent);
}

/** One line naming the task, how its run ended, its last report line and any answer recorded since. */
export function staleLine(task: StaleTask, at: Date = now()): string {
    if (task.reason === "waiting") return `${task.id} (${task.project}) is active, waiting on ${task.waitingOn ?? "?"}`;
    const last = task.lastLine === null ? "" : `; last report line: "${task.lastLine}"`;
    const answers =
        task.reason === "none"
            ? ""
            : task.answers.length === 0
              ? "; no answer recorded since"
              : `; answer recorded since: ${task.answers.map((answer) => `${answer.id} "${answer.answer}"`).join(", ")}`;
    if (jawanFinished(task))
        return `${task.id} (${task.project}) is active, jawan ${task.agent} finished ${ago(at, task.endedAt ?? "")} (${task.evidence}): close or re-dispatch${last}${answers}`;
    return `${task.id} (${task.project}) is active but ${howEnded(task, at)}${last}${answers}`;
}

/** What the lead does about a stale task: dispatch one, re-dispatch it (naming its brief), revive it, or wait. */
export function redispatchCommand(task: StaleTask): string {
    if (task.reason === "waiting")
        return `nothing to dispatch while it waits; once that is through it gets a jawan (bin/toli task start ${task.id} --agent <id>) or moves on by itself`;
    if (task.reason === "parked")
        return `revive ${task.agent ?? "?"} in its lead session (omp pid ${task.session ?? "?"}) by messaging it there, or record it waiting (bin/toli task wait ${task.id} --on "<what>"), or hold/drop/done it; toli never re-dispatches a parked agent`;
    const brief = briefPath(task.project, task.id) ?? "<file>";
    if (task.reason === "none")
        return `dispatch one and record it (bin/toli task start ${task.id} --agent <id>, or bin/toli spawn --task ${task.id} --brief ${brief}), or hold/drop it`;
    const redispatch = `re-dispatch it now (bin/toli spawn --task ${task.id} --brief ${brief}, or bin/toli task start ${task.id} --agent <id>), or hold/drop/done it`;
    if (jawanFinished(task))
        return `close it if its work landed (bin/toli task done ${task.id}), else ${redispatch}; toli never re-dispatches a jawan that finished`;
    // A subagent killed with its lead session can leave its worktree on a detached HEAD with uncommitted work: the
    // re-dispatch picks it up there, and nothing deletes it.
    if ((task.reason === "session" || task.reason === "orphaned") && task.workspace !== null)
        return `${redispatch}; keep its workspace ${task.workspace}, which may hold its uncommitted work (git -C ${task.workspace} status first; never delete or reset it)`;
    return redispatch;
}
