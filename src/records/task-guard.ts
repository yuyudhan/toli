// What keeps a jawan's `bin/toli task done|hold|drop` on its own task: a brief that names another id (a delegator's,
// a stale one) must never change an unrelated task on this machine, nor take its report path. And what keeps a jawan
// out of other Sardars' lead panes (`fleet say`, `fleet start`).
import { ToliError } from "../core/util.ts";
import type { Task } from "./backlog.ts";

/**
 * The task id a `done`, `hold` or `drop` names, refused when this process is a jawan `bin/toli spawn` started for
 * another task (`TOLI_TASK`, src/jawans/supervise.ts). The lead, and native subagents with its environment, have no
 * TOLI_TASK; their delegated briefs already name this machine's ids (src/fleet/delegation-receive.ts).
 */
export function ownTask(id: string): string {
    const own = process.env.TOLI_TASK ?? "";
    if (own !== "" && id.toUpperCase() !== own.toUpperCase())
        throw new ToliError(`this jawan runs for ${own}: only the lead changes ${id.toUpperCase()}`);
    return id;
}

/** Who runs a `task hold`, for the note on a closed task it reopens. */
export function holderName(): string {
    const own = process.env.TOLI_TASK ?? "";
    if (own !== "") return `${own.toUpperCase()}'s jawan`;
    return process.env.TOLI_LEAD_TURN ? "the lead" : "a command outside any jawan run";
}

/**
 * Refuse a command that types into other machines' lead panes (`fleet say`, `fleet start`) when this process is a
 * jawan: one `bin/toli spawn` started (TOLI_ROLE=jawan), for a task (TOLI_TASK) or not. Its result goes to its own
 * lead, which alone talks to other Sardars. A native subagent has the lead's environment and is not seen here; its
 * brief's rules forbid `fleet` (docs/brief-template.md).
 */
export function refuseLeadTyping(command: string): void {
    const own = process.env.TOLI_TASK ?? "";
    let who = "";
    if (own !== "") who = `this jawan runs for ${own.toUpperCase()}`;
    else if (process.env.TOLI_ROLE === "jawan") who = "this is a jawan";
    if (who !== "")
        throw new ToliError(
            `${who}: ${command} types into other machines' lead panes; report to your lead; the lead uses bin/toli talk`,
        );
}

/** `reports/T<n>.md` at the end of a report path: the task whose report it is. */
const REPORT_OF = /(?:^|[\\/])reports[\\/](T\d+)\.md$/i;

/** Refuse a `task done --report` path that is another task's report (`reports/T<n>.md` of a different `T<n>`). */
export function requireOwnReport(report: string | undefined, task: Pick<Task, "id" | "project">): void {
    const owner = report === undefined ? undefined : REPORT_OF.exec(report)?.[1]?.toUpperCase();
    if (owner !== undefined && owner !== task.id)
        throw new ToliError(
            `${report} is ${owner}'s report: ${task.id}'s goes in data/projects/${task.project}/reports/${task.id}.md`,
        );
}
