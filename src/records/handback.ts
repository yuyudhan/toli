// `task handback <id> --reason "..." [--full]` (docs/sardars.md "Handing work back"): work another machine delegated
// here goes back to it, and its report queues the delegator's `--for` task again (src/records/delegation-sync.ts).
import { Args } from "../core/args.ts";
import { out, ToliError } from "../core/util.ts";
import { defaultSetter, fullText, HANDBACK_FULL_MINUTES, setFull } from "../fleet/full.ts";
import { cancelQueuedRunsOf, type Task, updateTask } from "./backlog.ts";

/**
 * Give task `id`, which another machine delegated here, back to it with `reason`: it is dropped here, and its report
 * queues the delegator's `--for` task again with the reason, never dropping it.
 */
export function handBack(id: string, reason: string): Task {
    return updateTask(id, (entry) => {
        if (entry.delegatedBy === undefined)
            throw new ToliError(`${entry.id} was not delegated here: drop it instead (bin/toli task drop ${entry.id})`);
        if (entry.status === "done" || entry.status === "dropped")
            throw new ToliError(`${entry.id} is ${entry.status}`);
        entry.status = "dropped";
        entry.handedBack = reason;
        entry.dropReason = reason;
        entry.notes.push(`handed back to ${entry.delegatedBy.machine}: ${reason}`);
        delete entry.waitingOn;
    });
}

/**
 * `task handback <id> --reason "..." [--full]`: give a task another machine delegated here back to it (overloaded,
 * not cloned, wrong machine). `--full` also marks this machine full for two hours (`lead full`), so no lead offers it
 * more work.
 */
export function handback(argv: string[]): void {
    const args = new Args(argv, { values: ["reason"], booleans: ["full"] });
    args.maxPositional(1);
    const reason = args.str("reason")?.trim();
    if (!reason) throw new ToliError('task handback needs --reason "..."');
    const task = handBack(args.pos(0, "id"), reason);
    out(`${task.id}\thanded back to ${task.delegatedBy?.machine}: ${reason}`);
    cancelQueuedRunsOf(task.id, "handed back");
    if (args.bool("full"))
        out(fullText(setFull(`handed back ${task.id}: ${reason}`, HANDBACK_FULL_MINUTES, defaultSetter())));
}
