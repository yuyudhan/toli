// `task drop <id> [--reason "..."] [--note "..."]` and `task note <id> "<note>"`: a task is given up and says why, or
// gains a note in any status. A dropped task's queued jawan runs are cancelled (never started), each named in the
// output; a run already started is left to finish, never signalled. Each of its delegations still open on another
// machine is dropped there too, with the reason and note (src/records/delegated-drop.ts).
import { Args } from "../core/args.ts";
import { out, ToliError } from "../core/util.ts";
import { cancelQueuedRunsOf, updateTask } from "./backlog.ts";
import { forwardDrops } from "./delegated-drop.ts";
import { ownTask } from "./task-guard.ts";
import { describeTask } from "./task-line.ts";

/**
 * `--reason` is kept on the task (`dropReason`, shown by `task show` and `task list`) and noted as `dropped: <reason>`,
 * so its delegator reads it in the update too; `--note` is added as a note. Both go to the owners it is dropped on.
 */
function drop(argv: string[]): void {
    const args = new Args(argv, { values: ["reason", "note"] });
    args.maxPositional(1);
    const words = (name: "reason" | "note"): string | undefined => {
        const value = args.str(name)?.trim();
        if (value === "") throw new ToliError(`task drop --${name} needs the ${name} ("..." in words)`);
        return value;
    };
    const reason = words("reason");
    const note = words("note");
    const task = updateTask(ownTask(args.pos(0, "id")), (entry) => {
        entry.status = "dropped";
        if (reason !== undefined) {
            entry.dropReason = reason;
            entry.notes.push(`dropped: ${reason}`);
        }
        if (note !== undefined) entry.notes.push(note);
    });
    out(describeTask(task));
    cancelQueuedRunsOf(task.id, "dropped");
    forwardDrops(task, { reason, note });
}

/** `task note <id> "<note>"`: add a note to a task in any status; prints the task. */
function addNote(argv: string[]): void {
    const args = new Args(argv);
    args.maxPositional(2);
    const id = args.pos(0, "id");
    const text = args.pos(1, "note").trim();
    if (text === "") throw new ToliError("task note needs the note in words");
    out(describeTask(updateTask(ownTask(id), (entry) => entry.notes.push(text))));
}

/** Run `task drop` or `task note`; false for any other subcommand. */
export function dropTaskCommand(sub: string, argv: string[]): boolean {
    if (sub === "drop") drop(argv);
    else if (sub === "note") addNote(argv);
    else return false;
    return true;
}
