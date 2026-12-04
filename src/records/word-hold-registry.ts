// The register of questions held for the user's word (state/word-holds.json, docs/sardars.md "Questions for the
// user"): each sender's question is held once, a reminder or one already answered never holds again, and a question on
// the subject of an open hold carrying another machine's question (the same words from any machine, or the same ticket
// key such as `GOPRO-668`) joins that hold as a note instead of opening another; its asker is added to `askedBy`, and
// the user's one answer goes to each (src/records/hold-askers.ts). The register also keeps when the tick first looked
// at the inbox and the inbox items it read (src/records/word-holds.ts holdInboxWords).
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import { ticketKeys } from "../fleet/placement.ts";
import { loadBacklog, type Task, updateTask } from "./backlog.ts";
import { collapse } from "./word-question.ts";

/** One held question: the task holding it and where it came from. */
type HeldWord = { task: string; at: string; source: string };

/**
 * state/word-holds.json: when the tick first looked at the inbox (it never holds what arrived before), held questions
 * by sender and question, and inbox items the tick already read, by file.
 */
export type Registry = { since?: string; holds: Record<string, HeldWord>; read: Record<string, string> };

/** A held question is remembered this long, so a reminder weeks later still does not hold it twice. */
const HELD_KEEP_MS = 60 * 86_400_000;
/** The tick looks this far back in the inbox. */
export const SCAN_MS = 86_400_000;
/** A held task still carries a registered question when its own question holds this much of it. */
const CARRIED_CHARS = 60;

/** A question compared without case, spacing or a trailing reminder. */
const askedText = (question: string): string => collapse(question).toLowerCase().slice(0, 400);

export function loadRegistry(): Registry {
    const raw = readJson<Partial<Registry>>(paths.wordHolds(), {});
    return { ...(raw.since === undefined ? {} : { since: raw.since }), holds: raw.holds ?? {}, read: raw.read ?? {} };
}

/** Drop held questions past HELD_KEEP_MS and read marks past the scan window. */
export function prune(registry: Registry): void {
    const at = now().getTime();
    for (const [key, held] of Object.entries(registry.holds))
        if (at - Date.parse(held.at) > HELD_KEEP_MS) delete registry.holds[key];
    for (const [file, read] of Object.entries(registry.read))
        if (at - Date.parse(read) > 2 * SCAN_MS) delete registry.read[file];
}

/** A task held here only to carry other machines' question: not an escalated `--for` task, which is work of its own. */
const carriesQuestion = (task: Task): boolean =>
    task.heldFrom === undefined ? (task.askedBy ?? []).length > 0 : task.delegates?.[task.heldFrom] === undefined;

/**
 * The open hold a question joins instead of being held anew: a task still held here to carry a registered question
 * that asks the same words, from any machine, or names a ticket key the new question names too: the same subject,
 * however each peer words it.
 */
function openHold(registry: Registry, tasks: Task[], question: string): Task | undefined {
    const asked = askedText(question);
    const keys = ticketKeys(question);
    for (const [key, word] of Object.entries(registry.holds)) {
        const task = tasks.find((entry) => entry.id === word.task);
        if (task?.status !== "held" || task.question === undefined || !carriesQuestion(task)) continue;
        const registered = key.slice(key.indexOf("\n") + 1);
        // A task held again since with a question of its own carries the registered one no longer.
        if (!askedText(task.question).includes(registered.slice(0, CARRIED_CHARS))) continue;
        if (registered === asked || ticketKeys(task.question).some((ticket) => keys.includes(ticket))) return task;
    }
    return undefined;
}

/** `asker` (a machine, or a delegated task's fleet id) asks held task `id`'s question too: noted, and answered with it. */
function joinHold(id: string, asker: string, question: string, source: string): Task {
    return updateTask(id, (entry) => {
        if (entry.heldFrom !== asker && !(entry.askedBy ?? []).includes(asker))
            entry.askedBy = [...(entry.askedBy ?? []), asker];
        entry.notes.push(
            `${asker} asks this too (${source}): ${collapse(question)}\nThe answer goes to ${asker} as well.`,
        );
    });
}

/**
 * How a question for the user's word was taken: held as a new hold, joined to an open hold of the same subject, a
 * `repeat` of one held before (a reminder, or one already answered), or `unplaced` when there was nowhere to hold it.
 */
export type HoldOutcome = { kind: "held" | "joined"; task: Task } | { kind: "repeat" } | { kind: "unplaced" };

/**
 * Hold `from`'s question once. A question this sender asked before is a repeat. One on the subject of an open hold
 * (openHold) joins it, its `asker` added to the machines answered with it. Else `hold` holds it, or returns null when
 * there is nowhere to hold it, which registers nothing.
 */
export function holdOnce(
    from: string,
    question: string,
    source: string,
    asker: string,
    hold: () => Task | null,
): HoldOutcome {
    return withLock(paths.lock("word-holds"), () => {
        const registry = loadRegistry();
        const key = `${from}\n${askedText(question)}`;
        if (registry.holds[key] !== undefined) return { kind: "repeat" };
        const open = openHold(registry, loadBacklog().tasks, question);
        const task = open === undefined ? hold() : joinHold(open.id, asker, question, source);
        if (task === null) return { kind: "unplaced" };
        prune(registry);
        registry.holds[key] = { task: task.id, at: now().toISOString(), source };
        writeJsonAtomic(paths.wordHolds(), registry);
        return { kind: open === undefined ? "held" : "joined", task };
    });
}
