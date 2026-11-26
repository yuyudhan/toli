// `task defer <id> --until <date> [--reason "..."]`: a task to take up later (a dated reminder, work parked until a
// release) leaves the active list as a hold that stays out of the Needs-you queue until its date, then returns there
// with the question whether to take it up now (src/records/needs.ts). Answering it releases it as any hold does.
import { Args } from "../core/args.ts";
import { now, out, ToliError } from "../core/util.ts";
import { parseUntil } from "../fleet/full.ts";
import { cancelQueuedRunsOf, type Task, updateTask } from "./backlog.ts";
import { ownTask } from "./task-guard.ts";
import { describeTask } from "./task-line.ts";

/** Whether `task` is a deferred hold whose date has not come yet: it waits out of sight until then. */
export function deferredUntilLater(task: Task, at: Date): boolean {
    return task.status === "held" && task.deferredUntil !== undefined && Date.parse(task.deferredUntil) > at.getTime();
}

/** Run `task defer`; false when `sub` is another subcommand. */
export function deferTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "defer") return false;
    const args = new Args(argv, { values: ["until", "reason"] });
    args.maxPositional(1);
    const value = args.str("until");
    if (value === undefined) throw new ToliError('task defer needs --until "<date>" (an ISO date or time, or 30m, 2h)');
    const until = new Date(now().getTime() + parseUntil(value) * 60_000).toISOString();
    const reason = args.str("reason")?.trim() ?? "";
    const task = updateTask(ownTask(args.pos(0, "id")), (entry) => {
        if (entry.status === "done" || entry.status === "dropped")
            throw new ToliError(`${entry.id} is ${entry.status}: nothing to defer`);
        entry.status = "held";
        entry.deferredUntil = until;
        // Held from its date: the Needs-you queue ages it, and re-surfaces it as stale, from then on.
        entry.heldAt = until;
        entry.question = `Deferred until ${until}${reason === "" ? "" : ` (${reason})`}: take it up now?`;
        entry.options = [
            { choice: "resume", outcome: "dispatch it now" },
            { choice: "later", outcome: "defer it again (bin/toli task defer)" },
            { choice: "drop", outcome: "drop it (bin/toli task drop)" },
        ];
        entry.recommend = "resume";
        entry.notes.push(`deferred until ${until}${reason === "" ? "" : `: ${reason}`}`);
        for (const field of ["blocks", "reversible", "staleSurfacedAt", "waitingOn", "answer"] as const)
            delete entry[field];
    });
    out(describeTask(task));
    out(`${task.id} deferred: off the active list, back in Needs-you on ${until}`);
    cancelQueuedRunsOf(task.id, "deferred");
    return true;
}
