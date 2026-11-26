// `task show <id> [--json]`: one task whole, where `task list` prints one line per task: its hold (question, options,
// recommendation, what it blocks), answer, wait, brief, report, commit, delegation, times and every note.
import { Args } from "../core/args.ts";
import { out, printJson, ToliError } from "../core/util.ts";
import { loadBacklog, type Task } from "./backlog.ts";
import { briefPath } from "./stale.ts";
import { describeTask } from "./task-line.ts";

/** `- <label>: <value>`, with every line of a multi-line value after the first indented under it. */
function field(label: string, value: string): string {
    return `- ${label}: ${value.replaceAll("\n", "\n  ")}`;
}

/** The lines `task show` prints for `task`, its one-line description first. */
export function showTask(task: Task): string[] {
    const lines = [describeTask(task)];
    const add = (label: string, value: string | undefined): void => {
        if (value !== undefined && value !== "") lines.push(field(label, value));
    };
    add("question", task.question);
    if (task.options?.length)
        add(
            "options",
            task.options.map((option, index) => `${index + 1}. ${option.choice} => ${option.outcome}`).join("; "),
        );
    add("recommend", task.recommend);
    add("blocks", task.blocks);
    add("held", task.heldAt);
    add("answer", task.answer);
    add("answered", task.answeredAt);
    add("waiting on", task.waitingOn);
    add("tier", task.tier);
    add("brief", briefPath(task.project, task.id) ?? undefined);
    add("report", task.report);
    add("commit", task.commit);
    add("created", task.createdAt);
    add("started", task.startedAt);
    add("updated", task.updatedAt);
    add("done", task.doneAt);
    if (task.notes.length > 0) {
        lines.push("- notes:");
        for (const note of task.notes) lines.push(`  - ${note.replaceAll("\n", "\n    ")}`);
    }
    return lines;
}

/** Run `task show`; false when `sub` is not `show`. */
export function showTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "show") return false;
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(1);
    const id = args.pos(0, "id").toUpperCase();
    const task = loadBacklog().tasks.find((entry) => entry.id === id);
    if (task === undefined) throw new ToliError(`unknown task "${id}"`);
    if (args.bool("json")) printJson(task);
    else for (const line of showTask(task)) out(line);
    return true;
}
