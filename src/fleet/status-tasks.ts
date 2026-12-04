// The open tasks a machine names in its status report (`resources --json` `tasks`), so `peer ask <peer> status` says
// what a peer works on, not only how much. Bounded on both ends: at most STATUS_TASKS_MAX tasks, each title masked by
// the machine's secret redactor (src/jawans/redact-config.ts) before it is cut to STATUS_TITLE_MAX characters, and a
// peer's list is cut to the same bounds again when it is read here.
import { redactText } from "../jawans/redact-config.ts";
import type { Task } from "../records/backlog.ts";

/** The most tasks a status report names. */
export const STATUS_TASKS_MAX = 10;
/** The longest title a status report carries, in characters (an ellipsis included). */
export const STATUS_TITLE_MAX = 80;

/** Most pressing first: the work under way, then the work waiting for a jawan, then the work waiting on a person. */
const OPEN = ["active", "queued", "held"] as const;
type OpenStatus = (typeof OPEN)[number];

/** One task in a status report. */
export type StatusTask = { id: string; project: string; status: OpenStatus; title: string };

/** A status report's tasks: how many are open there, and the first STATUS_TASKS_MAX of them. */
export type StatusTasks = { open: number; list: StatusTask[] };

/** `text` on one line (control characters and runs of whitespace as one space), cut to STATUS_TITLE_MAX. */
function oneLine(text: string): string {
    const flat = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
    return flat.length <= STATUS_TITLE_MAX ? flat : `${flat.slice(0, STATUS_TITLE_MAX - 1)}…`;
}

/** This machine's open tasks for its status report: active, then queued, then held, in backlog order. */
export function statusTasks(tasks: readonly Task[]): StatusTasks {
    const list: StatusTask[] = [];
    let open = 0;
    for (const status of OPEN)
        for (const task of tasks) {
            if (task.status !== status) continue;
            open += 1;
            // Masked whole, then cut: a cut first could leave half a secret the redactor no longer recognises.
            if (list.length < STATUS_TASKS_MAX)
                list.push({ id: task.id, project: task.project, status, title: oneLine(redactText(task.title)) });
        }
    return { open, list };
}

function isOpen(value: unknown): value is OpenStatus {
    return OPEN.some((status) => status === value);
}

/** A peer's `tasks` field, held to the same bounds; undefined when it sent none (a toli older than the field). */
export function parseStatusTasks(raw: unknown): StatusTasks | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("field tasks is not an object");
    const fields = new Map(Object.entries(raw));
    const open = fields.get("open");
    const list: unknown = fields.get("list");
    if (typeof open !== "number" || !Number.isInteger(open) || open < 0)
        throw new Error("field tasks.open is not a count");
    if (!Array.isArray(list)) throw new Error("field tasks.list is not a list");
    return {
        open,
        list: list.slice(0, STATUS_TASKS_MAX).map((item: unknown) => {
            if (typeof item !== "object" || item === null) throw new Error("field tasks.list holds a non-object");
            const parts = new Map(Object.entries(item));
            const id = parts.get("id");
            const project = parts.get("project");
            const status = parts.get("status");
            const title = parts.get("title");
            if (typeof id !== "string" || typeof project !== "string" || typeof title !== "string" || !isOpen(status))
                throw new Error("field tasks.list needs id, project, an open status and title");
            return { id: oneLine(id), project: oneLine(project), status, title: oneLine(title) };
        }),
    };
}

/**
 * `peer ask <peer> status`'s task lines: a header saying how many of the open tasks are shown, then one line each,
 * `T12 active toli: <title>`.
 */
export function statusTasksText(tasks: StatusTasks | undefined): string[] {
    if (tasks === undefined) return ["tasks: not reported (its toli is older than task titles in status)"];
    if (tasks.list.length === 0) return ["tasks: none open"];
    const shown = tasks.open > tasks.list.length ? `${tasks.list.length} of ${tasks.open} open` : `${tasks.open} open`;
    return [
        `tasks (${shown}):`,
        ...tasks.list.map((task) => `  ${task.id} ${task.status} ${task.project}: ${task.title}`),
    ];
}
