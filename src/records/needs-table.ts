// `bin/toli needs --table [--batch N] [--size 5] [--renumber]`: the Needs-you queue as one markdown table the lead
// pastes to the user as is, so the question format comes from code rather than from the lead's memory. Each open
// question has a stable number, Q<n>, kept in state/needs-numbers.json: a question keeps its number while it waits, a
// new one takes the next number from a counter that only grows, and an answered or closed one retires its number, so
// no number ever means a different question. Rows print in number order, `size` a batch, under a line with the total.
// `bin/toli task answer Q<n> "<words>"` answers the task holding that number; a retired number is refused, naming its
// task. `--renumber` deliberately numbers the open questions from Q1 again in queue order (blocking first, then oldest).
import { questionsGoTo } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, ToliError, withLock, writeJsonAtomic } from "../core/util.ts";
import type { Task } from "./backlog.ts";
import { matchOption } from "./hold-options.ts";
import { type NeedItem, type Needs, queueOrder } from "./needs.ts";

export const DEFAULT_TABLE_SIZE = 5;

const QUESTION_REF = /^Q(\d+)$/i;

/** One question's number: `heldAt` tells this hold from a later one of the same task. */
type Numbered = { q: number; id: string; heldAt: string };
type Retired = Numbered & { retiredAt: string };
/** `next`: the number the next new question takes; numbers below it are open, retired, or dropped by a renumber. */
type QuestionNumbers = { next: number; open: Numbered[]; retired: Retired[] };

const EMPTY: QuestionNumbers = { next: 1, open: [], retired: [] };
/**
 * How long a retired number still names its task when refused. Older ones are forgotten (still refused, as unknown:
 * the counter never hands a number out twice), so the file stays small.
 */
const RETIRED_KEEP_MS = 30 * 86_400_000;

/**
 * The question's first sentence on one line: the table cell stays short, the full text stays in `bin/toli needs`. A
 * `.`, `?` or `!` inside parentheses (a quoted word of the user's) does not end it.
 */
function firstSentence(text: string): string {
    const flat = text.replace(/\s+/g, " ").trim();
    let depth = 0;
    for (let index = 0; index < flat.length; index++) {
        const char = flat[index];
        if (char === "(") depth++;
        else if (char === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0 && (char === "." || char === "?" || char === "!") && (flat[index + 1] ?? " ") === " ")
            return flat.slice(0, index + 1);
    }
    return flat;
}

/** One markdown cell: no line breaks, and a `|` in the text never splits the column. */
function cell(text: string): string {
    return text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
}

function questionCell(item: NeedItem): string {
    if (item.question === null) return `(held with no question: re-hold ${item.id} with --question)`;
    const options = item.options.map((option, index) => `(${index + 1}) ${option.choice}`);
    const question = firstSentence(item.question);
    return options.length === 0 ? question : `${question} ${options.join("; ")}`;
}

function pickCell(item: NeedItem): string {
    if (item.recommend === null) return "none";
    const option = matchOption(item.options, item.recommend);
    return option === undefined ? item.recommend : `${option.choice} (${item.options.indexOf(option) + 1})`;
}

/** A `--batch`/`--size` value: a whole number of at least 1. */
function positive(value: string | undefined, name: string, fallback: number): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) throw new ToliError(`--${name} must be a whole number of at least 1`);
    return parsed;
}

/**
 * Bring the stored numbers in line with the queue and return each waiting task's number: a question no longer
 * waiting (answered, dropped, deferred, or held again with a new question) retires its number, and each new question
 * takes the next one, in queue order. `renumber` first forgets every number, so the queue counts from Q1 again.
 */
export function numberQuestions(needs: Needs, renumber: boolean): Map<string, number> {
    const items = queueOrder(needs);
    return withLock(paths.lock("needs-numbers"), () => {
        const stored = renumber ? EMPTY : readJson<QuestionNumbers>(paths.needsNumbers(), EMPTY);
        const waiting = new Map(items.map((item) => [item.id, item.heldAt]));
        const at = now();
        const retiredAt = at.toISOString();
        const keepSince = at.getTime() - RETIRED_KEEP_MS;
        const open: Numbered[] = [];
        const retired = stored.retired.filter((entry) => Date.parse(entry.retiredAt) >= keepSince);
        for (const entry of stored.open) {
            if (waiting.get(entry.id) === entry.heldAt) open.push(entry);
            else retired.push({ ...entry, retiredAt });
        }
        let next = stored.next;
        for (const item of items) {
            if (open.some((entry) => entry.id === item.id)) continue;
            open.push({ q: next, id: item.id, heldAt: item.heldAt });
            next++;
        }
        writeJsonAtomic(paths.needsNumbers(), { next, open, retired } satisfies QuestionNumbers);
        return new Map(open.map((entry) => [entry.id, entry.q]));
    });
}

/**
 * Batch `batch` (1-based) of `size` rows of the queue, in question-number order, as a markdown table under its total
 * line and over its reply line. `numbers` holds each waiting task's Q number (numberQuestions). On a machine whose
 * questions go to another (`forwardedTo`), the user answers them there, so the reply line says so instead.
 */
export function renderNeedsTable(needs: Needs, numbers: Map<string, number>, batch: number, size: number): string[] {
    if (needs.total === 0) return ["Needs you (0): nothing is waiting on the user"];
    const numbered = queueOrder(needs).map((item) => {
        const q = numbers.get(item.id);
        if (q === undefined) throw new ToliError(`${item.id} is waiting but has no question number`);
        return { q, item };
    });
    numbered.sort((a, b) => a.q - b.q);
    const batches = Math.ceil(numbered.length / size);
    if (batch > batches)
        throw new ToliError(`batch ${batch} does not exist: ${numbered.length} questions make ${batches} of ${size}`);
    const rows = numbered.slice((batch - 1) * size, batch * size);
    const waiting = `${numbered.length} question${numbered.length === 1 ? "" : "s"} waiting`;
    const lines = [
        `${waiting}, batch ${batch} of ${batches}`,
        "| Q# | Ask | Question | Project | Context | My pick |",
        "|---|---|---|---|---|---|",
    ];
    for (const { q, item } of rows) {
        const ask = item.heldFrom === null ? item.id : `${item.id} (${item.heldFrom})`;
        const held = `held ${item.ageDays}d`;
        const context = item.blocks === null ? held : `blocks ${item.blocks}; ${held}`;
        const cells = [ask, questionCell(item), item.project, context, pickCell(item)].map(cell);
        lines.push(`| Q${q} | ${cells.join(" | ")} |`);
    }
    const more = batch < batches ? `; say "next batch" for more` : "";
    const to = needs.forwardedTo;
    if (to !== undefined) {
        lines.push(`Sent to ${to}: nobody sits at this machine, so never ask these here${more}.`);
        return lines;
    }
    // The example quotes this batch's own rows: its first, and its third (or last), as the user would reply.
    const example = [`Q${rows[0]?.q}: yes`];
    if (rows.length > 1) example.push(`Q${rows[Math.min(3, rows.length) - 1]?.q}: 2`);
    lines.push(`Reply "${example.join(", ")}" (option numbers or own words)${more}.`);
    return lines;
}

/** `needs --table`: number the waiting questions and print one batch of them. */
export function printNeedsTable(
    needs: Needs,
    batchValue: string | undefined,
    sizeValue: string | undefined,
    renumber: boolean,
): string {
    const batch = positive(batchValue, "batch", 1);
    const size = positive(sizeValue, "size", DEFAULT_TABLE_SIZE);
    return renderNeedsTable(needs, numberQuestions(needs, renumber), batch, size).join("\n");
}

/** Whether a `task answer` id is a question number (`Q3`) rather than a task id. */
export function isQuestionRef(ref: string): boolean {
    return QUESTION_REF.test(ref);
}

/**
 * The task id question `ref` (`Q<n>`) stands for. Refused, naming its task, when that question no longer waits (it
 * was answered or closed since), so a reply never lands on another task; refused too when no question had that number.
 */
export function resolveQuestionRef(ref: string, tasks: Task[]): string {
    const to = questionsGoTo();
    if (to !== null)
        throw new ToliError(
            `${ref}: this machine's questions go to ${to}, where the user answers them; answer by task id`,
        );
    const q = Number(QUESTION_REF.exec(ref)?.[1]);
    const numbers = readJson<QuestionNumbers>(paths.needsNumbers(), EMPTY);
    const entry = numbers.open.find((item) => item.q === q) ?? numbers.retired.find((item) => item.q === q);
    if (entry === undefined) {
        const given = numbers.next > 1 ? `numbers given so far run to Q${numbers.next - 1}` : "none was given yet";
        throw new ToliError(
            `${ref} is not a Needs-you question number here (${given}); print \`bin/toli needs --table\` and answer by its numbers`,
        );
    }
    const task = tasks.find((item) => item.id === entry.id);
    // The queue's own identity of a hold (needs.ts needItem): a later hold of the same task is a new question.
    if (task?.status === "held" && (task.heldAt ?? task.updatedAt) === entry.heldAt) return entry.id;
    const reheld = task?.status === "held";
    const current = numbers.open.find((item) => item.id === entry.id && item.q !== q);
    let state: string;
    if (task === undefined) state = `${entry.id} is no longer in the backlog`;
    else if (reheld && current !== undefined) state = `${entry.id} asks again as Q${current.q}`;
    else if (reheld) state = `${entry.id} asks again; print \`bin/toli needs --table\` for its number`;
    else state = `${entry.id} is ${task.status}`;
    const which = reheld ? "earlier question" : "question";
    throw new ToliError(
        `${ref} was ${entry.id}'s ${which}, which is no longer waiting (${state}); nothing was answered`,
    );
}
