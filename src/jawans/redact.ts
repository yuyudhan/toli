// Secret redaction for what a jawan prints: pure and dependency-free. A secret-shaped value is replaced by
// `<redacted:rule>` (the rule's name), the key around it stays, and everything else comes through byte for byte.
// Masking is idempotent, and `RedactStream` gives the same result for any chunking of a text: it holds an incomplete
// trailing line (and a private key block still open) back until it can be judged whole. Rules: src/jawans/redact-rules.ts;
// the per-machine additions (config/redact.json, values from secrets files): src/jawans/redact-config.ts.
import { BUILTIN_RULES } from "./redact-rules.ts";

/**
 * One named pattern. `pattern` carries the `g` and `d` flags; `group` (default the named group `val`; 0 is the whole
 * match) is the part replaced. `hints` (lowercase) let the rule be skipped on text holding none of them; `keep` can
 * decline a value (a placeholder, a short word) from it and the AFTER_CONTEXT characters after it (a name that goes on
 * into code: `getToken(`); `skip` can decline it from the SKIP_CONTEXT characters before it (a key that only ends like
 * a credential's name: `bypass`, `input_tokens`).
 */
export type Rule = {
    name: string;
    pattern: RegExp;
    group?: string | number;
    hints?: readonly string[];
    keep?: (value: string, after: string) => boolean;
    skip?: (before: string) => boolean;
};

/** How much text before a value a rule's `skip` sees, and after it a rule's `keep`. */
const SKIP_CONTEXT = 48;
const AFTER_CONTEXT = 32;

/** Exact values to mask wherever they appear (the contents of a secrets file, toli's own `.env`), under one rule name. */
export type ExactValues = { name: string; values: readonly string[] };

export type Redactor = (text: string) => string;

/** What every mask starts with. */
export const MASK_PREFIX = "<redacted:";

/** The text that replaces a value masked by rule `name`. */
export function mask(name: string): string {
    return `${MASK_PREFIX}${name}>`;
}

function applyRule(text: string, rule: Rule): string {
    const group = rule.group ?? "val";
    let out = "";
    let last = 0;
    let changed = false;
    for (const match of text.matchAll(rule.pattern)) {
        const span = typeof group === "number" ? match.indices?.[group] : match.indices?.groups?.[group];
        if (span === undefined) continue;
        const [start, end] = span;
        const value = text.slice(start, end);
        if (value.startsWith(MASK_PREFIX) || rule.keep?.(value, text.slice(end, end + AFTER_CONTEXT)) === false)
            continue;
        if (rule.skip?.(text.slice(Math.max(0, start - SKIP_CONTEXT), start)) === true) continue;
        out += text.slice(last, start) + mask(rule.name);
        last = end;
        changed = true;
    }
    return changed ? out + text.slice(last) : text;
}

/** A redactor: the built-in rules, `rules` after them, and `exact` values before all (so their name wins). */
export function createRedactor(options: { rules?: readonly Rule[]; exact?: readonly ExactValues[] } = {}): Redactor {
    const rules = [...BUILTIN_RULES, ...(options.rules ?? [])];
    const exact = (options.exact ?? []).map(({ name, values }) => ({
        name,
        values: [...values].sort((a, b) => b.length - a.length),
    }));
    return (text) => {
        let result = text;
        for (const { name, values } of exact)
            for (const value of values) if (result.includes(value)) result = result.split(value).join(mask(name));
        // The hints are checked against one lowercase copy, taken after the exact values: an earlier rule's mask never
        // makes a later rule worth running, and a hint that only a masked value held costs one wasted scan.
        const lower = result.toLowerCase();
        for (const rule of rules) {
            if (rule.hints !== undefined && !rule.hints.some((hint) => lower.includes(hint))) continue;
            result = applyRule(result, rule);
        }
        return result;
    };
}

/** The built-in rules alone. */
export const redact: Redactor = createRedactor();

/** A trailing line longer than this is released in pieces, keeping OVERLAP characters back, rather than held for ever. */
const MAX_HELD = 64 * 1024;
const OVERLAP = 1024;
/** A private key block still open past this is masked and its remaining body dropped unseen. */
const MAX_KEY = 256 * 1024;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
/** What of a dropped block's text is kept to find an END marker split across chunks. */
const MARKER_TAIL = 64;

const lineStart = (text: string, index: number): number =>
    Math.max(text.lastIndexOf("\n", index - 1), text.lastIndexOf("\r", index - 1)) + 1;

/**
 * Where the line holding the last BEGIN marker starts, when no END follows it within `text`'s first `end` characters
 * (the complete lines); -1 when no block is open there.
 */
function openKeyStart(text: string, end: number): number {
    if (!text.includes("PRIVATE KEY")) return -1;
    let begin: RegExpMatchArray | undefined;
    for (const match of text.matchAll(KEY_BEGIN)) begin = match;
    if (begin?.index === undefined) return -1;
    return KEY_END.test(text.slice(begin.index + begin[0].length, end)) ? -1 : lineStart(text, begin.index);
}

/**
 * Redacts text that arrives in chunks. Whole lines are masked and released as they complete; the incomplete last line
 * stays held until its end arrives (or `flush`), so a secret split across chunks is seen whole, and so is a private key
 * block, held from its BEGIN line until the line with its END is complete. A line past MAX_HELD with no newline, or a
 * block past MAX_KEY, is released rather than held for ever (a secret straddling that cut can slip through; see
 * docs/redaction.md).
 */
export class RedactStream {
    private held = "";
    private skipping = false;

    constructor(private readonly redactor: Redactor) {}

    push(chunk: string): string {
        let text = this.held + chunk;
        this.held = "";
        if (this.skipping) {
            const end = KEY_END.exec(text);
            if (end === null) {
                this.held = text.slice(-MARKER_TAIL);
                return "";
            }
            text = text.slice(end.index + end[0].length);
            this.skipping = false;
        }
        let cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
        const open = openKeyStart(text, cut);
        if (open >= 0) {
            if (text.length - open > MAX_KEY) {
                this.skipping = true;
                return this.redactor(text.slice(0, open)) + mask("private-key");
            }
            cut = Math.min(cut, open);
        } else if (text.length - cut > MAX_HELD) {
            const limit = text.length - OVERLAP;
            const space = Math.max(text.lastIndexOf(" ", limit), text.lastIndexOf("\t", limit));
            cut = space >= cut ? space + 1 : limit;
        }
        this.held = text.slice(cut);
        return this.redactor(text.slice(0, cut));
    }

    /** What is still held, masked. The stream can go on after it. */
    flush(): string {
        const rest = this.held;
        this.held = "";
        return this.skipping ? "" : this.redactor(rest);
    }
}
