// A delegator's drop reaches the owner (docs/sardars.md "Results and questions go back", T899). On the delegating
// machine, `task drop T<n>` gives the work up: each delegation of it still open on its owner gets a drop, an `answer`
// outbox item whose words start with DROP_MARK, so it travels every route an answer does (ssh, HTTPS, relay, pull) and
// is applied once by its id. On the owner, `task answer T<n> "<drop words>" --from <delegator>` drops the task: its
// hold closes and nothing raises it again. A forwarder dropping its own copy sends nothing: the work lives on with the
// owner it forwarded it to.
import { fleetMachine, loadMachine } from "../core/config.ts";
import { out, stamp, warn } from "../core/util.ts";
import { type AnswerBody, queuedText, sendNow } from "../jobs/outbox.ts";
import { cancelQueuedRunsOf, type Task, updateTask } from "./backlog.ts";
import { requireDelegator } from "./delegated-answer.ts";
import { fleetId, splitFleetId } from "./delegation-report.ts";
import { addInboxItem } from "./inbox.ts";
import { describeTask } from "./task-line.ts";

/** How a drop's words start; an owner on a toli before T899 records them as an ordinary answer its lead reads. */
const DROP_MARK = "[toli drop] ";
/** The dropped task's fleet id in a drop's words. */
const DROPPED_ID = /^\[toli drop\] (\S+) /;
/** The delegator's `--reason` and `--note` lines after a drop's first line (one line each). */
const DROP_REASON = /^reason: (.+)$/m;
const DROP_NOTE = /^note: (.+)$/m;

/** Whether `words` forwarded by a delegator are its drop, not an answer. */
function isDrop(words: string): boolean {
    return words.startsWith(DROP_MARK);
}

/**
 * The delegations of `task` its owners may still work on: neither reported done or dropped nor handed back. A
 * delegation whose receipt has not landed yet has no fleet id here, so it gets no drop.
 */
function openDelegations(task: Task): string[] {
    return [...(task.delegatedTo ?? []), ...(task.slices ?? [])].filter((fid) => {
        const state = task.delegates?.[fid];
        return state === undefined || (state.status !== "done" && state.status !== "dropped" && !state.handedBack);
    });
}

/**
 * After `task drop` here: send each open delegation of `task` a drop, with the reason and note the lead gave. A task
 * delegated here itself (a forwarder's copy) sends none. An owner that cannot be reached now gets it from the minute
 * tick; one that cannot be named is warned about, and the drop here stands.
 */
export function forwardDrops(task: Task, why: { reason: string | undefined; note: string | undefined }): void {
    if (task.delegatedBy !== undefined) return;
    const self = loadMachine().name;
    const words = [
        `${DROP_MARK}${fleetId(self, task.id)} was dropped by ${self}'s lead: the work is given up`,
        ...(why.reason === undefined ? [] : [`reason: ${why.reason.replace(/\s+/g, " ")}`]),
        ...(why.note === undefined ? [] : [`note: ${why.note.replace(/\s+/g, " ")}`]),
    ].join("\n");
    for (const fid of openDelegations(task)) {
        const { machine, id } = splitFleetId(fid);
        if (machine === null) continue;
        const dropId = `drop-${machine}-${id}-${self}-${stamp()}`;
        const body = JSON.stringify({ id, answer: words, answerId: dropId } satisfies AnswerBody);
        try {
            const sent = sendNow(self, fleetMachine(machine), "answer", `drop ${fid}`, body, dropId);
            if (sent.delivered) {
                out(`${machine} dropped ${fid} too`);
                continue;
            }
            if (!sent.pulled) warn(sent.error);
            out(`drop for ${fid} ${queuedText(machine, sent)}`);
        } catch (error) {
            warn(
                `${fid} was not told of the drop: ${error instanceof Error ? error.message : String(error)}; tell its lead: bin/toli talk ${machine} "${task.id} is dropped here: drop ${id}"`,
            );
        }
    }
}

/**
 * `task answer <id> "<drop words>" --from <delegator> [--answer-id <id>]`: the delegator dropped the work, so this
 * task is dropped too, held or not, its queued runs cancelled and its lead woken (a jawan already running is never
 * signalled). A copy already applied (by its id), or one for a task already done or dropped, changes nothing.
 */
export function receiveDrop(id: string, from: string, words: string, dropId: string | undefined): boolean {
    if (!isDrop(words)) return false;
    const change: { was?: Task["status"] } = {};
    const task = updateTask(id, (entry) => {
        requireDelegator(entry, from);
        if (dropId !== undefined && entry.answerIds?.includes(dropId)) return;
        if (dropId !== undefined) entry.answerIds = [...(entry.answerIds ?? []), dropId];
        if (entry.status === "done" || entry.status === "dropped") return;
        change.was = entry.status;
        const dropped = DROPPED_ID.exec(words)?.[1] ?? from;
        entry.notes.push(
            `${dropped} was dropped by ${from}'s lead while ${entry.id} was ${entry.status}: the work is given up here too`,
        );
        entry.status = "dropped";
        const reason = DROP_REASON.exec(words)?.[1];
        const note = DROP_NOTE.exec(words)?.[1];
        if (reason !== undefined) {
            entry.dropReason = reason;
            entry.notes.push(`dropped: ${reason}`);
        }
        if (note !== undefined) entry.notes.push(`${from}'s note: ${note}`);
        delete entry.waitingOn;
    });
    if (change.was === undefined) {
        out(`${task.id} is ${task.status}: ${from}'s drop changes nothing here`);
        return true;
    }
    out(describeTask(task));
    cancelQueuedRunsOf(task.id, "dropped");
    const jawan = task.agent === undefined ? "" : ` Its jawan ${task.agent} is not stopped: stop it if it still runs.`;
    addInboxItem(
        from,
        `${task.id} dropped by ${from}`,
        `${from}'s lead dropped the work ${task.id} was delegated for, so toli dropped ${task.id} here (it was ${change.was}).${jawan}\n\n${words}`,
    );
    return true;
}
