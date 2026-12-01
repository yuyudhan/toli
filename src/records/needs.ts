// The Needs-you queue: every held task is one decision waiting on the user. `bin/toli needs` lists them grouped by
// project, blocking and oldest first, with a one-line reply hint each; the digest shows the same list at its top,
// flags holds with no question text (a bug: jawans must hold with a question), and re-surfaces a hold unanswered
// for `needs.staleDays` (config/machine.json, default 7) once, with the option to drop it. `--table` prints the queue as
// the numbered markdown table the lead pastes to the user (src/records/needs-table.ts).
import { Args } from "../core/args.ts";
import { machineSettings, questionsGoTo } from "../core/config.ts";
import { now, out, printJson, ToliError } from "../core/util.ts";
import { loadBacklog, type Task, updateBacklog } from "./backlog.ts";
import { deferredUntilLater } from "./defer.ts";
import { type HoldOption, matchOption } from "./hold-options.ts";
import { printNeedsTable } from "./needs-table.ts";

export const DEFAULT_STALE_DAYS = 7;
const DAY_MS = 86_400_000;

export type NeedItem = {
    id: string;
    project: string;
    title: string;
    /** null: held with no question text, which is a bug to fix (re-hold with --question). */
    question: string | null;
    options: HoldOption[];
    recommend: string | null;
    blocks: string | null;
    /** Held with `--reversible`: its recommendation may be applied when it stays unanswered. */
    reversible: boolean;
    /** Held with `--owner-only`: only this machine's owner answers it, here; another machine's answer is refused. */
    ownerOnly: boolean;
    heldAt: string;
    ageDays: number;
    /** Unanswered for at least the stale threshold. */
    stale: boolean;
    /** Already re-surfaced as stale by an earlier digest. */
    staleSurfaced: boolean;
    /** A hold carrying another machine's question (`task escalate`): that task's fleet id, `<machine>/T<n>`. */
    heldFrom: string | null;
    /** What the user can type to answer, e.g. `T12: 1`. */
    reply: string;
};

export type NeedsGroup = { project: string; items: NeedItem[] };

/**
 * `forwardedTo`: on a worker nobody sits at (docs/sardars.md "Machines nobody sits at"), the coordinator these
 * questions went to; its user answers them there and the answers come back. Absent on any other machine.
 */
export type Needs = { total: number; staleDays: number; groups: NeedsGroup[]; forwardedTo?: string };

/** `needs.staleDays` from config/machine.json; a missing or invalid value falls back to the default. */
export function staleDays(): number {
    const days = machineSettings().needs?.staleDays;
    return typeof days === "number" && Number.isFinite(days) && days > 0 ? days : DEFAULT_STALE_DAYS;
}

function replyHint(task: Task): string {
    const options = task.options ?? [];
    if (options.length === 0) return `"${task.id}: <answer>"`;
    const recommended = task.recommend === undefined ? undefined : matchOption(options, task.recommend);
    const number = recommended === undefined ? 1 : options.indexOf(recommended) + 1;
    return `"${task.id}: ${number}" (any option number, or own words)`;
}

function needItem(task: Task, at: Date, days: number): NeedItem {
    const heldAt = task.heldAt ?? task.updatedAt;
    const ageDays = Math.max(0, Math.floor((at.getTime() - Date.parse(heldAt)) / DAY_MS));
    const question = task.question?.trim();
    return {
        id: task.id,
        project: task.project,
        title: task.title,
        question: question ? question : null,
        options: task.options ?? [],
        recommend: task.recommend ?? null,
        blocks: task.blocks ?? null,
        reversible: task.reversible === true,
        ownerOnly: task.ownerOnly === true,
        heldAt,
        ageDays,
        heldFrom: task.heldFrom ?? null,
        stale: ageDays >= days,
        staleSurfaced: task.staleSurfacedAt !== undefined,
        reply: replyHint(task),
    };
}

/** Blocking holds first, then the oldest, then by id. */
function urgency(a: NeedItem, b: NeedItem): number {
    const blocking = Number(b.blocks !== null) - Number(a.blocks !== null);
    if (blocking !== 0) return blocking;
    if (a.heldAt !== b.heldAt) return a.heldAt < b.heldAt ? -1 : 1;
    return Number(a.id.slice(1)) - Number(b.id.slice(1));
}

/**
 * The held tasks as the Needs-you queue: grouped by project, most urgent group and item first. A task deferred to a
 * later date (`task defer`, src/records/defer.ts) joins it on that date.
 */
export function needsQueue(tasks: Task[], at: Date = now(), days: number = staleDays()): Needs {
    const items = tasks
        .filter((task) => task.status === "held" && !deferredUntilLater(task, at))
        .map((task) => needItem(task, at, days))
        .sort(urgency);
    const groups: NeedsGroup[] = [];
    for (const item of items) {
        const group = groups.find((entry) => entry.project === item.project);
        if (group === undefined) groups.push({ project: item.project, items: [item] });
        else group.items.push(item);
    }
    return { total: items.length, staleDays: days, groups };
}

/** Every item of the queue in urgency order across projects: the order `needs --table` numbers them in. */
export function queueOrder(needs: Needs): NeedItem[] {
    return needs.groups.flatMap((group) => group.items).sort(urgency);
}

/** `needs` with `forwardedTo` set when this machine sends its questions to the coordinator (`attended: false`). */
export function withForwarding(needs: Needs): Needs {
    const to = questionsGoTo();
    return to === null ? needs : { ...needs, forwardedTo: to };
}

/**
 * Mark stale holds the digest has not yet re-surfaced and return their ids, so each stale hold is raised once.
 * Re-holding a task clears the mark.
 */
export function takeStaleHolds(needs: Needs): Set<string> {
    const due = new Set(
        needs.groups.flatMap((group) =>
            group.items.filter((item) => item.stale && !item.staleSurfaced).map((item) => item.id),
        ),
    );
    if (due.size === 0) return due;
    const stamp = now().toISOString();
    updateBacklog((backlog) => {
        for (const task of backlog.tasks) {
            if (due.has(task.id) && task.status === "held") task.staleSurfacedAt = stamp;
        }
    });
    return due;
}

function itemLines(item: NeedItem, resurface: ReadonlySet<string>, forwarded: boolean): string[] {
    const facts = [`held ${item.ageDays}d`];
    if (item.blocks !== null) facts.push(`blocks: ${item.blocks}`);
    if (item.reversible) facts.push("reversible: the recommendation applies if it stays unanswered");
    if (item.ownerOnly) facts.push("owner only: this machine's owner answers it here, never another machine");
    if (item.question === null)
        return [
            `    ${item.id} ${item.title} (${facts.join("; ")})`,
            `      BUG: held with no question; ask its jawan or re-hold: bin/toli task hold ${item.id} --question "..." --option "<choice> => <then>"`,
        ];
    const lines = [`    ${item.id} ${item.title}: ${item.question} (${facts.join("; ")})`];
    item.options.forEach((option, index) => {
        const mark = option.choice === item.recommend ? " (recommended)" : "";
        lines.push(`      ${index + 1}. ${option.choice} => ${option.outcome}${mark}`);
    });
    if (item.options.length === 0 && item.recommend !== null) lines.push(`      recommended: ${item.recommend}`);
    if (resurface.has(item.id) && !forwarded)
        lines.push(
            `      STALE: unanswered ${item.ageDays}d; ask once more, or drop it: bin/toli task drop ${item.id}`,
        );
    if (!forwarded) lines.push(`      reply ${item.reply}`);
    return lines;
}

/** `Needs you (N):` and its lines, as `bin/toli needs` and the top of the digest print them. */
export function renderNeeds(needs: Needs, resurface: ReadonlySet<string> = new Set()): string[] {
    if (needs.total === 0) return ["Needs you (0):", "  nothing is waiting on the user"];
    const to = needs.forwardedTo;
    const lines = [
        to === undefined
            ? `Needs you (${needs.total}):`
            : `Needs you (${needs.total}), sent to ${to}: nobody sits at this machine, so never ask these here`,
    ];
    for (const group of needs.groups) {
        lines.push(`  ${group.project}:`);
        for (const item of group.items) lines.push(...itemLines(item, resurface, to !== undefined));
    }
    lines.push(
        to === undefined
            ? `  record each reply verbatim: bin/toli task answer T<n> "<the user's words>", then dispatch it`
            : `  the user answers each at ${to}; the answer releases the task here and wakes this lead to resume it`,
    );
    return lines;
}

/** `toli needs [--json | --table [--batch N] [--size N] [--renumber]]`: the Needs-you queue; `--table` numbers it. */
export function needsCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json", "table", "renumber"], values: ["batch", "size"] });
    args.maxPositional(0);
    const needs = withForwarding(needsQueue(loadBacklog().tasks));
    if (args.bool("table")) {
        out(printNeedsTable(needs, args.str("batch"), args.str("size"), args.bool("renumber")));
        return;
    }
    if (args.has("batch") || args.has("size") || args.bool("renumber"))
        throw new ToliError("--batch, --size and --renumber go with --table");
    if (args.bool("json")) {
        printJson(needs);
        return;
    }
    const stale = new Set(
        needs.groups.flatMap((group) => group.items.filter((item) => item.stale).map((item) => item.id)),
    );
    out(renderNeeds(needs, stale).join("\n"));
}
