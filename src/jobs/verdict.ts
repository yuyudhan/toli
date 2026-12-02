// A headless job run that exited 0 without `bin/toli job finish` (T4714): its final message is still its result, ok
// when it states one of the verdicts the job's prompt asks its result's first line for, else `unfinished`.
// Details: docs/jobs.md.

/** A quoted template in a prompt: single quotes that open and close outside a word, so `result's` never opens one. */
const TEMPLATE = /(?<![\p{L}\p{N}])'([^'\n]+?)'(?![\p{L}\p{N}])/gu;
/** A template's verdict word: its leading capitalised words (`TAGGED <tag>` gives TAGGED, `ON TRACK: ...` ON TRACK). */
const VERDICT = /^[A-Z][A-Z0-9]*(?:[ -][A-Z][A-Z0-9]*)*(?=$|[\s:<,;.(])/;
/** Where a sentence ends outside quotes. */
const SENTENCE_END = /[.!?](\s|$)/;
/** What may come before a verdict on its line: list, quote, heading and emphasis marks. */
const LINE_MARKS = /^[\s>#*_`-]*/;

/**
 * The verdict words a job's prompt asks its result's first line to start with: in each sentence naming the first
 * line, the leading capitalised words of every quoted template after it. A template that starts lower-case (`'Last
 * updated: <UTC>'`) or with a single capital is no verdict.
 */
export function verdictWords(prompt: string): string[] {
    const words = new Set<string>();
    for (const mention of prompt.matchAll(/\bfirst line\b/gi)) {
        let from = mention.index + mention[0].length;
        const template = new RegExp(TEMPLATE.source, TEMPLATE.flags);
        template.lastIndex = from;
        for (let quoted = template.exec(prompt); quoted !== null; quoted = template.exec(prompt)) {
            if (SENTENCE_END.test(prompt.slice(from, quoted.index))) break;
            const word = VERDICT.exec(quoted[1] ?? "")?.[0];
            if (word !== undefined && word.length >= 2) words.add(word);
            from = quoted.index + quoted[0].length;
        }
    }
    return [...words];
}

export type DerivedResult = { status: "ok" | "unfinished"; why: string };

/**
 * The status of a run's final message: ok when a line of it starts with one of the prompt's verdict words (any
 * non-empty message when the prompt names none), unfinished otherwise; `why` says which.
 */
export function deriveResult(prompt: string, finalMessage: string): DerivedResult {
    if (finalMessage.trim() === "") return { status: "unfinished", why: "omp printed no final message" };
    const words = verdictWords(prompt);
    if (words.length === 0) return { status: "ok", why: "the job names no verdict line" };
    const starts = (line: string, word: string): boolean =>
        line.startsWith(word) && !/[\p{L}\p{N}]/u.test(line[word.length] ?? "");
    let verdict: string | undefined;
    for (const line of finalMessage.split("\n")) {
        const bare = line.replace(LINE_MARKS, "");
        verdict = words.find((word) => starts(bare, word));
        if (verdict !== undefined) break;
    }
    return verdict === undefined
        ? { status: "unfinished", why: `it states none of the job's verdict lines (${words.join(", ")})` }
        : { status: "ok", why: `it states the job's verdict line (${verdict})` };
}
