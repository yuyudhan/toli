// A delegated task reports to the machine that delegated it (docs/sardars.md): whenever its owner changes its status,
// question, notes, commit or report, the owner sends the task as it is now to the delegating machine, where
// `bin/toli delegation update` writes it back onto the `--for` task (src/records/delegation-sync.ts) and, for a new
// outcome (done, held, dropped), wakes that machine's lead with `<owner>/T<n> <status>: <title>`. Delivery goes
// through the outbox, so an unreachable delegator gets it from the minute tick; a repeat is applied once. Each report
// carries the whole task (src/records/update-fit.ts), so a new one replaces the one still waiting there (T2226).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { coordinatorName, type FleetMachine, fleetMachine, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, requireName, stamp, ToliError, warn } from "../core/util.ts";
import { redactText } from "../jawans/redact-config.ts";
import { type OutboxItem, sendNow } from "../jobs/outbox.ts";
import { queuedItems } from "../jobs/outbox-queue.ts";
import { fitTitle } from "../peer/envelope.ts";
import type { Status, Task } from "./backlog.ts";
import type { HoldOption } from "./hold-options.ts";
import { liveDelegations } from "./placement.ts";
import { fitUpdate } from "./update-fit.ts";

/** A delegating machine's task that a delegated task works for: `<machine>/<task>`. */
export type Upstream = { machine: string; task: string };

/**
 * Who handed a task to this machine (`bin/toli delegate`, docs/sardars.md); results and questions go back there.
 * `key` is the delegated work's delegationKey (src/fleet/delegate.ts): a repeat of it while this task is open is this
 * task. `upstream` is the chain above `machine` when it forwarded its own delegated task here (origin first): each
 * of those tasks gets the same reports, so the work's originator follows it wherever it went. `slice`: `machine`
 * delegated this task as a slice (its own jawan keeps the `--for` task), so work this task forwards on reports to
 * this task alone, never to the machines above. `refusedBy`: machines that refused this task's report because they
 * record no delegation of their task to it (src/records/report-refusal.ts); no further report goes to them.
 */
export type DelegatedBy = {
    machine: string;
    task?: string;
    id: string;
    key?: string;
    at: string;
    upstream?: Upstream[];
    slice?: true;
    refusedBy?: string[];
};

/** The last state of one delegated task, as its owner sent it (`delegation update`). */
export type DelegateState = {
    status: Status;
    /** The owner's `updatedAt`: an update no newer than this one is a repeat and is skipped. */
    updatedAt: string;
    /** How many of the owner's notes are already copied onto the `--for` task, counted over all of its notes. */
    notes: number;
    question?: string;
    options?: HoldOption[];
    recommend?: string;
    blocks?: string;
    commit?: string;
    /** The owner handed the work back (`task handback`) with this reason: it no longer counts for the `--for` task. */
    handedBack?: string;
    /**
     * The owner forwarded the work on (its update named `forwardedTo`): once it drops its copy, the work lives only in
     * those delegations, so this one no longer counts for the `--for` task either way.
     */
    forwarded?: true;
    /**
     * This machine answered the owner's current question (`task answer <owner>/T<n>`): the answer item's id and when.
     * A second answer is refused until the owner reports another state, so a lead that sees the question again before
     * the owner's update lands never sends it twice (T2151).
     */
    answered?: { id: string; at: string };
};

/** The delegation fields of a task (src/records/backlog.ts `Task`). */
export type DelegationFields = {
    /** Set on a task another machine's lead delegated here: its report goes back to that machine. */
    delegatedBy?: DelegatedBy;
    /** Fleet ids (`<machine>/T<n>`) of tasks this one was delegated as: once all are done, so is this task. */
    delegatedTo?: string[];
    /**
     * Fleet ids of slices of this task delegated while its own jawan works on it: their outcome adds notes, its commit
     * and report, and a wake, but never changes this task's status (src/records/delegation-sync.ts).
     */
    slices?: string[];
    /**
     * Delegations this task follows because work it delegated was forwarded on (fleet id -> the delegation that
     * forwarded it): while one is open, the forwarder places the work and this task's `delegate --for` is refused
     * (src/records/placement.ts placementRefusal).
     */
    forwardedBy?: Record<string, string>;
    /**
     * Delegations sent from this task (`delegate --for`) whose receipt, with the task's fleet id, has not landed yet
     * (queued, pulled, or still crossing): `id` is the delegation's id. The owner's report can arrive first (it handed
     * the work back or dropped it on arrival), and is taken for this task by that id (src/peer/envelope.ts).
     */
    sending?: Array<{ machine: string; id: string }>;
    /** Each delegated task's last reported state, by fleet id. */
    delegates?: Record<string, DelegateState>;
    /** `task escalate`: this hold is a delegated task's question; answering it here also answers it there. */
    heldFrom?: string;
    /** Machines (or delegated tasks' fleet ids) that asked this held question too: the answer here goes to each. */
    askedBy?: string[];
    /** `task handback`: this delegated task was given back to its delegator, for this reason. */
    handedBack?: string;
    /**
     * Verify work (`delegate --verify`): it checks ship work another jawan or machine made, so a machine verify-only
     * for the project takes it (docs/projects.md "Verify-only machines"). Its jawan is a verifier (`--work verify`).
     */
    verify?: true;
    /**
     * On a delegated task: the delegator's answers applied here (`task answer --from <m> --answer-id <id>`). A copy of
     * one already applied (a retried delivery) is dropped, never noted again (T2151).
     */
    answerIds?: string[];
};

/** What travels to the delegator (JSON on `delegation update`'s stdin). */
export type DelegationUpdate = {
    owner: string;
    id: string;
    /** The delegator's own task this one works for, when the delegation named one. */
    forTask?: string;
    task: Pick<Task, "status" | "title" | "updatedAt" | "notes"> &
        Partial<Pick<Task, "question" | "options" | "recommend" | "blocks" | "commit" | "handedBack">>;
    /** Earliest notes left out to fit the body limit (src/records/update-fit.ts): `task.notes` starts after them. */
    notesSkipped?: number;
    /**
     * The delegation's id (`delegatedBy.id`), in the update to the delegator: it names the delegation the `--for` task
     * sent before it knew this task's fleet id (`sending`).
     */
    delegation?: string;
    /**
     * Fleet ids this delegated task was itself delegated on as (its live `delegatedTo`): the work goes on there, and
     * the receiving task follows those too.
     */
    forwardedTo?: string[];
    /**
     * Delegations this task forwarded the work to that were handed back (fleet id -> reason): the handback went
     * only to this task's owner, so the machines above learn of it from this update (T822).
     */
    forwardHandbacks?: Record<string, string>;
    /**
     * A worker's own held task raised to its coordinator (src/records/raise-holds.ts): no delegation, the question is
     * the user's, held in the coordinator's Needs-you queue in the owner's `project`.
     */
    forUser?: true;
    project?: string;
    /** The task's report file, read on the owner. */
    report: string | null;
    /** The wake the delegator's lead gets for a new outcome. */
    message: { title: string; body: string };
};

/** The statuses a delegator is woken for: the task finished, has a question, or was given up. */
export const REPORTED: readonly Status[] = ["done", "held", "dropped"];
const REPORT_LIMIT = 4000;

/** `<machine>/T<n>`: a task id unique across the fleet. */
export function fleetId(machine: string, id: string): string {
    return `${machine}/${id}`;
}

/** Split `<machine>/T<n>` into its owner and local id; a bare `T<n>` has no owner (this machine's). */
export function splitFleetId(id: string): { machine: string | null; id: string } {
    const slash = id.indexOf("/");
    if (slash < 0) return { machine: null, id: id.toUpperCase() };
    return { machine: id.slice(0, slash), id: id.slice(slash + 1).toUpperCase() };
}

/** The machines that may answer a delegated task's question: its delegator and every machine above it. */
export function delegators(by: DelegatedBy | undefined): string[] {
    return by === undefined ? [] : [by.machine, ...(by.upstream ?? []).map((entry) => entry.machine)];
}

/**
 * The machines whose answer this machine takes for `task` (`task answer --from`): a delegated task's delegator and
 * every machine above it; this machine's own task, raised to the coordinator (src/records/raise-holds.ts), the
 * coordinator.
 */
export function answerers(task: Task): string[] {
    if (task.delegatedBy !== undefined) return delegators(task.delegatedBy);
    const coordinator = coordinatorName();
    return coordinator === null ? [] : [coordinator];
}

/**
 * Every machine and task a delegated task reports to: its delegator, then the chain above it, less those that refused
 * a report as unrecorded there. A task handed back reports to its delegator alone: the machines above made no
 * delegation to it and follow the work through that delegator's task (T822).
 */
function reportTargets(task: Task, by: DelegatedBy): Array<{ machine: string; task?: string }> {
    const targets = [
        { machine: by.machine, ...(by.task === undefined ? {} : { task: by.task }) },
        ...(task.handedBack === undefined ? (by.upstream ?? []) : []),
    ];
    return targets.filter((target) => !(by.refusedBy ?? []).includes(target.machine));
}

/** The `upstream` chain a delegation or link carries (`what` names it in errors); absent is an empty chain. */
export function parseUpstream(value: unknown, what: string): Upstream[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new ToliError(`${what}: upstream must be a list of {machine, task}`);
    return value.map((entry: unknown) => {
        const machine: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "machine") : null;
        const task: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "task") : null;
        if (typeof machine !== "string" || typeof task !== "string")
            throw new ToliError(`${what}: upstream must be a list of {machine, task}`);
        return { machine: requireName("machine", machine), task: requireName("task", task) };
    });
}

/** Whether a change from `before` to `after` is one the delegator must get: anything its `--for` task mirrors. */
export function reportDue(before: Task, after: Task): boolean {
    if (after.delegatedBy === undefined) return false;
    return (
        before.status !== after.status ||
        before.question !== after.question ||
        before.notes.length !== after.notes.length ||
        before.commit !== after.commit ||
        before.report !== after.report
    );
}

function reportText(task: Task): string | null {
    if (task.report === undefined) return null;
    const path = isAbsolute(task.report) ? task.report : join(paths.root(), task.report);
    if (!existsSync(path)) return null;
    const text = redactText(readFileSync(path, "utf8")).trimEnd();
    return text.length <= REPORT_LIMIT
        ? text
        : `${text.slice(0, REPORT_LIMIT)}\n[... truncated; full report on the owner]`;
}

/**
 * The inbox message `by` (the delegator, by default, or a machine above it) gets for `task` as it is now. A task
 * dropped here while forwarded on reads "forwarded to <fleet id>": the work goes on there.
 */
export function delegationReport(
    owner: string,
    task: Task,
    by: { machine: string; task?: string } | undefined = task.delegatedBy,
): { title: string; body: string } {
    const id = fleetId(owner, task.id);
    const via = task.delegatedBy !== undefined && by?.machine !== task.delegatedBy.machine ? task.delegatedBy : null;
    const forwards = liveDelegations(task);
    const lines = [
        `- task: ${id} (${task.status}), owned by ${owner}`,
        ...(by?.task === undefined ? [] : [`- for: ${by.task} on ${by.machine}`]),
        ...(via === null
            ? []
            : [`- via: ${via.machine}${via.task === undefined ? "" : `/${via.task}`}, which forwarded it`]),
        ...(forwards.length === 0 ? [] : [`- forwarded to: ${forwards.join(", ")}`]),
        ...(task.commit === undefined ? [] : [`- commit: ${task.commit}`]),
        ...(task.report === undefined ? [] : [`- report (on ${owner}): ${task.report}`]),
        ...(task.dropReason === undefined || task.handedBack !== undefined ? [] : [`- dropped: ${task.dropReason}`]),
    ];
    if (task.handedBack !== undefined)
        lines.push(
            "",
            `${owner}'s lead handed this work back: ${task.handedBack}`,
            by?.task === undefined
                ? "Give it to another Sardar (`bin/toli delegate <machine> ...`) or do it here."
                : `${by.task} is queued again: give it to another Sardar (\`bin/toli delegate <machine> "<title>" --brief <file> --for ${by.task}\`) or dispatch it here.`,
        );
    if (task.status === "held") {
        lines.push("", "## Question", "", task.question ?? "");
        for (const [index, option] of (task.options ?? []).entries())
            lines.push(`${index + 1}. ${option.choice} => ${option.outcome}`);
        if (task.recommend !== undefined) lines.push(`Recommended: ${task.recommend}`);
        if (task.blocks !== undefined) lines.push(`Blocks: ${task.blocks}`);
        lines.push(
            "",
            ...(task.delegatedBy === undefined
                ? [
                      `${owner} raised this hold for the user: it is in your Needs-you queue (\`bin/toli needs\`), and his`,
                      `answer there goes to ${owner}, as does \`bin/toli task answer ${id} "<answer>"\`.`,
                  ]
                : [
                      `You delegated this work, so you answer it: \`bin/toli task answer ${id} "<answer>"\` (it goes to ${owner},`,
                      `whose lead resumes the work at once). Only a question that needs the user (push, merge, release, money,`,
                      `security, a destructive step, or his taste) goes to him: \`bin/toli task escalate ${id}\` puts it in your`,
                      "Needs-you queue, and his answer there goes to the owner too.",
                  ]),
        );
    }
    const notes = task.notes.slice(-3);
    if (notes.length > 0) lines.push("", "## Latest notes", "", ...notes.map((note) => `- ${note}`));
    const report = reportText(task);
    if (report !== null) lines.push("", "## Report", "", report);
    const status =
        task.handedBack !== undefined
            ? "handed back"
            : task.status === "dropped" && forwards.length > 0
              ? `forwarded to ${forwards.join(", ")}`
              : task.status;
    // Clipped to TITLE_MAX with an ellipsis, so no receiver refuses the update for its title; `task.title` stays whole.
    return { title: fitTitle(`${id} ${status}: ${task.title}`), body: lines.join("\n") };
}

/** The update for `task` as it is now, owned by `owner`, for `to` (its delegator by default, or one above it). */
export function delegationUpdate(
    owner: string,
    task: Task,
    to: { machine: string; task?: string } | undefined = task.delegatedBy,
): DelegationUpdate {
    const { status, title, updatedAt, notes, question, options, recommend, blocks, commit, handedBack } = task;
    const forwards = liveDelegations(task);
    const handbacks = Object.entries(task.delegates ?? {}).flatMap(([fid, state]) =>
        state.handedBack === undefined || !task.delegatedTo?.includes(fid) ? [] : [[fid, state.handedBack] as const],
    );
    const by = task.delegatedBy;
    const direct = by !== undefined && to?.machine === by.machine && to.task === by.task;
    return fitUpdate({
        owner,
        id: task.id,
        ...(to?.task === undefined ? {} : { forTask: to.task }),
        ...(direct ? { delegation: by.id } : {}),
        task: {
            status,
            title,
            updatedAt,
            notes,
            ...(question === undefined ? {} : { question }),
            ...(options === undefined ? {} : { options }),
            ...(recommend === undefined ? {} : { recommend }),
            ...(blocks === undefined ? {} : { blocks }),
            ...(commit === undefined ? {} : { commit }),
            ...(handedBack === undefined ? {} : { handedBack }),
        },
        ...(forwards.length === 0 ? {} : { forwardedTo: forwards }),
        ...(handbacks.length === 0 ? {} : { forwardHandbacks: Object.fromEntries(handbacks) }),
        report: reportText(task),
        message: delegationReport(owner, task, to),
    });
}

/** The task id, delegator task and task `updatedAt` of a queued update item, or null for any other item. */
function updateOf(item: OutboxItem): { id: string; forTask: unknown; updatedAt: unknown } | null {
    if (item.kind !== "update") return null;
    let body: unknown;
    try {
        body = JSON.parse(item.body);
    } catch {
        return null;
    }
    if (typeof body !== "object" || body === null || Reflect.get(body, "forUser") === true) return null;
    const id: unknown = Reflect.get(body, "id");
    const task: unknown = Reflect.get(body, "task");
    const updatedAt: unknown = typeof task === "object" && task !== null ? Reflect.get(task, "updatedAt") : undefined;
    return typeof id === "string" ? { id, forTask: Reflect.get(body, "forTask"), updatedAt } : null;
}

/**
 * Drop the reports of task `update.id` to `to` still queued whose task `updatedAt` is strictly older (T2226): `update`
 * holds all they had and more, so an unreachable delegator gets one update, not one per change. It runs after `sent`
 * is written, so a crash leaves one queued; one as new or newer stays, so two processes reporting the same task at
 * once (after updateTask released the backlog lock) leave the newer in any order. One being sent goes as it is.
 */
export function dropOlderReports(
    sent: string,
    to: { machine: string; task?: string },
    update: { id: string; task: { updatedAt: string } },
): void {
    for (const { file, item } of queuedItems()) {
        if (file === `${sent}.json` || item.to?.name !== to.machine) continue;
        const queued = updateOf(item);
        if (queued === null || queued.id !== update.id || queued.forTask !== to.task) continue;
        if (typeof queued.updatedAt === "string" && queued.updatedAt < update.task.updatedAt)
            rmSync(join(paths.outboxDir(), file), { force: true });
    }
}

/**
 * Send `task` as it is now to its delegator and every machine above it (`upstream`), each a fleet machine or a paired
 * peer (over HTTPS, docs/peers.md); a failure is a warning (the outbox keeps it for the tick).
 */
export function reportToDelegator(task: Task): void {
    const by = task.delegatedBy;
    if (by === undefined) return;
    const owner = loadMachine().name;
    const at = stamp(now());
    for (const to of reportTargets(task, by)) {
        let target: FleetMachine;
        try {
            target = fleetMachine(to.machine);
        } catch (error) {
            if (!(error instanceof ToliError)) throw error;
            warn(`${task.id}: its report to ${to.machine} was not sent: ${error.message}`);
            continue;
        }
        const update = delegationUpdate(owner, task, to);
        const id = to.machine === by.machine ? `update-${task.id}-${at}` : `update-${task.id}-${to.machine}-${at}`;
        const sent = sendNow(owner, target, "update", update.message.title, JSON.stringify(update), id);
        dropOlderReports(id, to, update);
        if (sent.delivered || sent.pulled) continue;
        // A refusal is final: the item already sits in state/outbox/cancelled/, and src/records/report-refusal.ts
        // stopped this task's reports to a machine that records no delegation of it.
        if (sent.refused !== undefined) warn(`${task.id}: ${to.machine} refused its report: ${sent.refused}`);
        else warn(`${task.id}: report to ${to.machine} queued (${sent.error}); the minute tick retries`);
    }
}
