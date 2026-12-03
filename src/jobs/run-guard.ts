// What toli itself refuses a scheduled job's headless run (docs/jobs.md "Scheduled runs follow fixed rules"), past
// the wording of its prompt (T4735: a job merged 8 PRs on a held task's recommended option, the user unasked):
// - `task answer`: an answer is the user's own words, which an unwatched run never has;
// - `task add`, `task start`, `spawn` and `resume` of work that names a held task: a recommended option is no answer;
// - `spawn` and `resume` of any work but scout: a scheduled run never pushes, merges, tags or opens a PR, and only a
//   scout's brief cannot carry such a step out. Talk, results, holds and `task add` for findings stay open to it.
import { ToliError } from "../core/util.ts";
import type { WorkType } from "../harness/models.ts";
import { loadBacklog } from "../records/backlog.ts";
import { JOB_RUN_ENV } from "./run-env.ts";

const TASK_REF = /\bT\d+\b/g;

/** The `<job> <runId>` this process runs under, or null outside a scheduled job's headless run. */
function jobRun(): string | null {
    const value = process.env[JOB_RUN_ENV];
    return value === undefined || value === "" ? null : value;
}

function refusal(run: string, action: string, why: string): ToliError {
    return new ToliError(
        `refusing to ${action} from scheduled job run ${run}: ${why}. Say so in the job result (\`bin/toli job finish\`); the user's lead decides.`,
    );
}

/** Refuse when `texts` name a task of this backlog that is held: its question still waits on the user. */
function refuseHeldNamed(run: string, action: string, texts: readonly string[]): void {
    const named = new Set(texts.flatMap((text) => text.match(TASK_REF) ?? []));
    if (named.size === 0) return;
    const held = loadBacklog()
        .tasks.filter((task) => task.status === "held" && named.has(task.id))
        .map((task) => task.id);
    if (held.length === 0) return;
    throw refusal(
        run,
        action,
        `it names held ${held.join(", ")}, whose question waits on the user's word. A recommended option is not an answer: only the user's own reply releases a hold`,
    );
}

/** `task answer` from a scheduled run: always refused, as the answer must be the user's own words. */
export function refuseJobAnswer(): void {
    const run = jobRun();
    if (run === null) return;
    throw refusal(
        run,
        "record an answer",
        "an answer is the user's own words, and nobody watches this run. A recommended option is not an answer",
    );
}

/** `task add` or `task start` from a scheduled run, refused when its title, notes or brief name a held task. */
export function refuseJobTaskWork(action: string, texts: readonly string[]): void {
    const run = jobRun();
    if (run !== null) refuseHeldNamed(run, action, texts);
}

/**
 * `spawn` or `resume` from a scheduled run: only scout work (no push, merge, tag or PR can ride on it), and none whose
 * brief, note or task (its id when held, title and notes) names a held task.
 */
export function refuseJobSpawn(
    action: string,
    work: WorkType | null,
    taskId: string | null,
    texts: readonly string[],
): void {
    const run = jobRun();
    if (run === null) return;
    if (work !== "scout")
        throw refusal(
            run,
            action,
            `a scheduled run never pushes, merges, tags or opens a PR, so it starts only scout jawans (Work: scout), not ${work ?? "work of no kind"}; file the work with \`bin/toli task add\` for the lead to dispatch`,
        );
    const task = taskId === null ? undefined : loadBacklog().tasks.find((entry) => entry.id === taskId);
    refuseHeldNamed(run, action, task === undefined ? texts : [...texts, task.id, task.title, ...task.notes]);
}
