// What the landing guard (src/fleet/landing-act.ts) reads of the fleet's task lists so it stops chasing work that is
// settled elsewhere: a verify it delegated that came back (done or dropped, with its verdict), local-only work its
// owner handed to the project's rail (an open task of the owner that names the tip and works through a delegation to a
// task on the rail), and work held on purpose (a held task that made, delegated or names it). Another machine's tasks
// are read as this machine last copied them (state/fleet-tasks/<m>.json, refreshed by `bin/toli task list --fleet`);
// this machine's own from its backlog.
import { loadBacklog, type Task } from "../records/backlog.ts";
import { cachedTasks } from "../records/fleet-tasks.ts";
import { type LandingItem, sameSha } from "./landing.ts";
import type { LandingState } from "./landing-act.ts";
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

/** Work held on purpose: the held task's fleet id, and why (its question, else its title). */
export type Hold = { id: string; reason: string };

function escaped(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `task`'s `text` names `item`: its tip as a sha token, or, in the task's own project, its branch as a whole token. */
function namesWork(task: Task, text: string, item: LandingItem): boolean {
    if (Array.from(text.matchAll(SHA)).some((match) => sameSha(match[0], item.sha))) return true;
    return (
        item.source === "branch" &&
        task.project === item.project &&
        new RegExp(`(?<![\\w./-])${escaped(item.ref)}(?![\\w/-]|\\.\\w)`).test(text)
    );
}

/**
 * The held task on any of `machines` (this machine, the work's owner, the project's rail) that holds `item` back on
 * purpose: the work's own task, the task that delegated or sliced it out, or one whose commit, title or a note names its
 * tip or branch. Null when no such task is held: the work is chased as usual.
 */
export function heldBy(lists: TaskLists, machines: readonly (string | null)[], item: LandingItem): Hold | null {
    for (const machine of new Set(machines)) {
        if (machine === null) continue;
        for (const task of lists(machine)) {
            if (task.status !== "held") continue;
            const id = `${machine}/${task.id}`;
            const handed = [...(task.delegatedTo ?? []), ...(task.slices ?? [])];
            const holds =
                id === item.task ||
                (item.task !== null && handed.includes(item.task)) ||
                (task.commit !== undefined && sameSha(task.commit, item.sha)) ||
                [task.title, ...task.notes].some((text) => namesWork(task, text, item));
            if (holds) return { id, reason: (task.question ?? task.title).replace(/\s+/g, " ").trim() };
        }
    }
    return null;
}

/**
 * Mark `item` held by `hold`; true when it is to be named this run: once per tip and hold (`acted` `held|<key>`,
 * recorded only when acting). Nothing is offered, verified or asked for it while the hold stands.
 */
export function markHeld(item: LandingItem, hold: Hold, acted: LandingState["acted"], at: Date, act: boolean): boolean {
    const key = `held|${item.key}`;
    const prior = acted[key];
    const named = prior?.sha !== item.sha || prior.to !== hold.id;
    const since = named || prior === undefined ? at.toISOString() : prior.at;
    Object.assign(item, { status: "held", held: hold.reason, to: hold.id, actedAt: since });
    if (named && act) acted[key] = { sha: item.sha, at: since, to: hold.id };
    return named;
}
