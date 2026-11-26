// `bin/toli scrub [--since <date>] [--dry-run]`: masks the secrets already in the jawan run logs and session logs toli
// can see (src/jawans/scrub-files.ts lists them), with the same rules as new output (src/jawans/redact.ts). It prints
// each file it changed with a count, never a matched value. A run still active is skipped (its harness may be writing),
// as is a file that changed while it was read; run it again once they are done.
import { lstatSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { Args } from "../core/args.ts";
import { paths } from "../core/paths.ts";
import { out, ToliError } from "../core/util.ts";
import { loadRedactor } from "./redact-config.ts";
import { MAX_SCRUB_BYTES, rewriteIfUnchanged, scrubbed, scrubFiles } from "./scrub-files.ts";

function shown(path: string): string {
    const inside = relative(paths.root(), path);
    return inside.startsWith("..") ? path : inside;
}

/** The time `--since` names (ms since the epoch); `2026-11-26` and full ISO times work. */
function sinceMs(text: string): number {
    const at = Date.parse(text);
    if (Number.isNaN(at))
        throw new ToliError(`scrub: --since "${text}" is not a date (2026-11-26, or 2026-11-26T10:00:00Z)`);
    return at;
}

export function scrubCommand(argv: string[]): number {
    const args = new Args(argv, { values: ["since"], booleans: ["dry-run"] });
    args.maxPositional(0);
    const since = args.str("since");
    const dryRun = args.bool("dry-run");
    const redactor = loadRedactor();
    const { files, skipped } = scrubFiles(since === undefined ? null : sinceMs(since));
    let changed = 0;
    let masked = 0;
    for (const file of files) {
        const stat = lstatSync(file);
        if (stat.size > MAX_SCRUB_BYTES) {
            out(`skipped ${shown(file)}: over ${MAX_SCRUB_BYTES / 1024 / 1024} MB`);
            continue;
        }
        const result = scrubbed(redactor, readFileSync(file).toString("latin1"));
        if (result.added === 0) continue;
        if (dryRun) out(`would scrub ${shown(file)}: ${result.added} masked`);
        else if (rewriteIfUnchanged(file, result.text, stat.size, stat.mtimeMs))
            out(`scrubbed ${shown(file)}: ${result.added} masked`);
        else {
            out(`skipped ${shown(file)}: changed while it was read; run scrub again`);
            continue;
        }
        changed += 1;
        masked += result.added;
    }
    if (skipped.length > 0) out(`skipped active runs (run scrub again when they end): ${skipped.join(", ")}`);
    out(
        `scrub: ${files.length} files read, ${changed} ${dryRun ? "with" : "scrubbed of"} secrets, ${masked} values masked${dryRun ? " (dry run: nothing written)" : ""}`,
    );
    return 0;
}
