// `task drop <id>`: the task is dropped and its queued jawan runs are cancelled (never started), each named in the
// output; a run already started is left to finish, never signalled. Each of its delegations still open on another
// machine is dropped there too (src/records/delegated-drop.ts).
import { Args } from "../core/args.ts";
import { out } from "../core/util.ts";
import { cancelQueuedRunsOf, updateTask } from "./backlog.ts";
import { forwardDrops } from "./delegated-drop.ts";
import { ownTask } from "./task-guard.ts";
import { describeTask } from "./task-line.ts";

function drop(argv: string[]): void {
    const args = new Args(argv);
    args.maxPositional(1);
    const task = updateTask(ownTask(args.pos(0, "id")), (entry) => {
        entry.status = "dropped";
    });
    out(describeTask(task));
    cancelQueuedRunsOf(task.id, "dropped");
    forwardDrops(task);
}

/** Run `task drop`; false for any other subcommand. */
export function dropTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "drop") return false;
    drop(argv);
    return true;
}
