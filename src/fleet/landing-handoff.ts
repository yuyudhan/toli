// What the landing guard (src/fleet/landing-act.ts) reads of the fleet's task lists so it stops chasing work that is
// settled elsewhere: a verify it delegated that came back (done or dropped, with its verdict), and local-only work its
// owner handed to the project's rail (an open task of the owner that names the tip and works through a delegation to a
// task on the rail). Another machine's tasks are read as this machine last copied them (state/fleet-tasks/<m>.json,
// refreshed by `bin/toli task list --fleet`); this machine's own from its backlog.
import { loadBacklog, type Task } from "../records/backlog.ts";
import { cachedTasks } from "../records/fleet-tasks.ts";
import { sameSha } from "./landing.ts";
import { VERIFIED } from "./landing-local.ts";

/** A verify's gaps verdict (docs/verify-brief-template.md, the landing verify brief): `verify GAPS <ref>@<sha>: ...`. */
const GAPS = /^(?:[\w.-]+\/T\d+: )?verify GAPS\b/;
/** A sha-like token in a task note. */
const SHA = /\b[0-9a-f]{7,40}\b/g;

/** A machine's tasks, read at most once per run. */
export type TaskLists = (machine: string) => readonly Task[];

export function taskLists(self: string): TaskLists {
    const read = new Map<string, readonly Task[]>();
    return (machine) => {
        const known = read.get(machine);
        if (known !== undefined) return known;
        const tasks = machine === self ? loadBacklog().tasks : cachedTasks(machine);
        read.set(machine, tasks);
        return tasks;
    };
}

/** A delegated verify that is over: its fleet id, when it closed, and its pass note when it passed. */
export type VerifyBack = { id: string; at: string; passed: string | null };

/**
 * The verify `self` delegated to `machine` as `title` (the landing guard's own title for that ref and tip), once its
 * latest such task there is done or dropped; null while it is open or not seen. Only a done task whose last verdict
 * note is a pass passed: a gaps verdict, no verdict or a drop did not.
 */
export function verifyBack(tasks: readonly Task[], machine: string, self: string, title: string): VerifyBack | null {
    let last: Task | undefined;
    for (const task of tasks)
        if (task.verify === true && task.delegatedBy?.machine === self && task.title === title)
            if (last === undefined || task.createdAt > last.createdAt) last = task;
    if (last === undefined || (last.status !== "done" && last.status !== "dropped")) return null;
    const verdict = last.notes.findLast((note) => GAPS.test(note) || VERIFIED.test(note));
    const passed = last.status === "done" && verdict !== undefined && !GAPS.test(verdict) ? verdict : null;
    return { id: `${machine}/${last.id}`, at: last.doneAt ?? last.updatedAt, passed };
}

/** Local work handed to the rail: the rail's fleet id that carries it, and since when. */
export type RailHandoff = { id: string; since: string };

/**
 * Whether `tip` is handed to `rail`: an open (queued, active or held) task in `tasks` (its owner's) names the tip in a
 * note and works through a delegation, or a slice, to a task on the rail that has not finished, dropped or handed it
 * back. Since: when the task started working through it, else its last change.
 */
export function railHandoff(tasks: readonly Task[], rail: string, tip: string): RailHandoff | null {
    for (const task of tasks) {
        if (task.status !== "queued" && task.status !== "active" && task.status !== "held") continue;
        if (!task.notes.some((note) => Array.from(note.matchAll(SHA)).some((match) => sameSha(match[0], tip))))
            continue;
        const id = [...(task.delegatedTo ?? []), ...(task.slices ?? [])].find((fid) => {
            const state = task.delegates?.[fid];
            const over =
                state !== undefined &&
                (state.handedBack !== undefined || state.status === "done" || state.status === "dropped");
            return fid.startsWith(`${rail}/`) && !over;
        });
        if (id !== undefined)
            return { id, since: (task.agent === id ? task.dispatchedAt : undefined) ?? task.updatedAt };
    }
    return null;
}
