// `bin/toli needs --table [--batch N] [--size 5]`: the Needs-you queue as one markdown table the lead pastes to the
// user as is, so the question format comes from code rather than from the lead's memory. Rows are numbered Q1.. in
// queue order (blocking first, then oldest), stable for the batch: batch 2 of size 5 is Q6..Q10. The printed batch's
// numbers are kept in state/needs-table.json, so `bin/toli task answer Q<n> "<words>"` answers the task that row
// showed; a map older than a day is refused, since the queue it numbered has moved on.
import { existsSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { now, readJson, ToliError, writeJsonAtomic } from "../core/util.ts";
import { matchOption } from "./hold-options.ts";
import { type NeedItem, type Needs, queueOrder } from "./needs.ts";

export const DEFAULT_TABLE_SIZE = 5;
/** How long a printed table's numbers answer tasks: after this, print it again. */
export const TABLE_MAX_AGE_MS = 24 * 3_600_000;

const QUESTION_REF = /^Q(\d+)$/i;

type TableRow = { q: number; id: string };
type TableMap = { printedAt: string; batch: number; batches: number; rows: TableRow[] };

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

export type NeedsTable = { lines: string[]; map: TableMap | null };

/**
 * Batch `batch` (1-based) of `size` rows of the queue as a markdown table and its reply line. `map` is the Q# to task
 * map to store; null when nothing is waiting, or when the questions go to another machine (`forwardedTo`), where the
 * user answers them, so no Q# here may answer them.
 */
export function renderNeedsTable(needs: Needs, batch: number, size: number): NeedsTable {
    if (needs.total === 0) return { lines: ["Needs you (0): nothing is waiting on the user"], map: null };
    const items = queueOrder(needs);
    const batches = Math.ceil(items.length / size);
    if (batch > batches)
        throw new ToliError(`batch ${batch} does not exist: ${items.length} questions make ${batches} of ${size}`);
    const first = (batch - 1) * size;
    const rows = items.slice(first, first + size).map((item, index) => ({ q: first + index + 1, item }));
    const lines = ["| Q# | Ask | Question | Project | Context | My pick |", "|---|---|---|---|---|---|"];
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
        lines.push(
            `Sent to ${to}: nobody sits at this machine, so never ask these here. Batch ${batch} of ${batches}${more}.`,
        );
        return { lines, map: null };
    }
    // The example quotes this batch's own rows: its first, and its third (or last), as the user would reply.
    const example = [`Q${first + 1}: yes`];
    if (rows.length > 1) example.push(`Q${first + Math.min(3, rows.length)}: 2`);
    lines.push(`Reply "${example.join(", ")}" (option numbers or own words). Batch ${batch} of ${batches}${more}.`);
    const map = {
        printedAt: now().toISOString(),
        batch,
        batches,
        rows: rows.map(({ q, item }) => ({ q, id: item.id })),
    };
    return { lines, map };
}

/** `needs --table`: print the batch and remember its Q# numbers for `task answer Q<n>`. */
export function printNeedsTable(needs: Needs, batchValue: string | undefined, sizeValue: string | undefined): string {
    const batch = positive(batchValue, "batch", 1);
    const size = positive(sizeValue, "size", DEFAULT_TABLE_SIZE);
    const table = renderNeedsTable(needs, batch, size);
    if (table.map !== null) writeJsonAtomic(paths.needsTable(), table.map);
    return table.lines.join("\n");
}

/** Whether a `task answer` id is a table row number (`Q3`) rather than a task id. */
export function isQuestionRef(ref: string): boolean {
    return QUESTION_REF.test(ref);
}

/** The task id row `ref` (`Q<n>`) showed in the last table printed; refused when there is none or it is over a day old. */
export function resolveQuestionRef(ref: string): string {
    const number = Number(QUESTION_REF.exec(ref)?.[1]);
    const file = paths.needsTable();
    const reprint = "print it again with `bin/toli needs --table` and answer by the new numbers";
    if (!existsSync(file)) throw new ToliError(`${ref}: no needs table was printed here; ${reprint}`);
    const map = readJson<TableMap | null>(file, null);
    const printed = map === null ? Number.NaN : Date.parse(map.printedAt);
    if (map === null || Number.isNaN(printed)) throw new ToliError(`${ref}: ${file} is unreadable; ${reprint}`);
    const ageMs = now().getTime() - printed;
    if (ageMs > TABLE_MAX_AGE_MS)
        throw new ToliError(
            `${ref}: the needs table was printed ${Math.floor(ageMs / 3_600_000)}h ago (over 24h), so its numbers are stale; ${reprint}`,
        );
    const row = map.rows.find((entry) => entry.q === number);
    if (row === undefined) {
        const shown = map.rows.map((entry) => `Q${entry.q}`).join(", ");
        throw new ToliError(`${ref} is not in the last needs table (batch ${map.batch}: ${shown}); ${reprint}`);
    }
    return row.id;
}
