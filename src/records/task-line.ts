// One task as the line `bin/toli task list` and every task write print. Verify work (ship shape marked `verify`) shows
// `verify` in the shape column.
import type { Task } from "./backlog.ts";

export function describeTask(task: Task): string {
    const extras: string[] = [];
    if (task.status === "held" && task.question) extras.push(`question: ${task.question}`);
    if (task.status === "dropped" && task.dropReason) extras.push(`reason: ${task.dropReason}`);
    if (task.agent) extras.push(`agent: ${task.agent}`);
    if (task.waitingOn !== undefined) extras.push(`waiting on: ${task.waitingOn}`);
    if (task.pinned !== undefined) extras.push(task.pinned === "" ? "pinned" : `pinned: ${task.pinned}`);
    if (task.commit) extras.push(`commit: ${task.commit}`);
    if (task.report) extras.push(`report: ${task.report}`);
    if (task.delegatedBy)
        extras.push(
            `delegated by ${task.delegatedBy.machine}${task.delegatedBy.task ? `/${task.delegatedBy.task}` : ""}`,
        );
    if (task.delegatedTo?.length) extras.push(`delegated to ${task.delegatedTo.join(", ")}`);
    const shape = task.verify === true ? "verify" : task.shape;
    return `${task.id}\t${task.status}\t${task.project}\t${shape}\t${task.title}${extras.length ? `\t(${extras.join("; ")})` : ""}`;
}
