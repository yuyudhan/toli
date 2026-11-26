// `bin/toli scrub [--since <date>] [--apply]`: finds the secrets already in the jawan run logs and session files toli
// can see (src/jawans/scrub-files.ts lists them), with the same rules as new output (src/jawans/redact.ts). It is a
// dry run unless `--apply` is given; `--apply` first keeps each file's original as `<file>.pre-scrub` (mode 0600, never
// over an existing one) and then replaces the file atomically. It prints each file with a count, never a matched
// value. It leaves alone, and says so: a run, job or lead turn toli's records show running; a file another process has
// open (the replacement is a rename, which would leave that process writing to a file with no name; when the probe
// cannot tell, every file not yet probed is skipped); a file that changed while it was read. A file that fails (no
// permission, no space) is reported with its error class and left untouched, the rest go on, and the exit code is 1.
import { lstatSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { Args } from "../core/args.ts";
import { paths } from "../core/paths.ts";
import { out, ToliError } from "../core/util.ts";
import { type OpenProbe, openProbe } from "./open-files.ts";
import { loadRedactor } from "./redact-config.ts";
import { BACKUP_SUFFIX, MAX_SCRUB_BYTES, rewriteWithBackup, scrubbed, scrubFiles } from "./scrub-files.ts";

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

/** An error's class (`EACCES`, `ENOSPC`, ...), never its message. */
function errorClass(error: unknown): string {
    const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
    return typeof code === "string" ? code : error instanceof Error ? error.name : "error";
}

/** Thrown inside a rewrite when the open-file probe could not answer. */
class ProbeFailed extends Error {}

type Tally = { changed: number; masked: number; open: number; failed: number; unprobed: number };

export function scrubCommand(argv: string[], probe: OpenProbe = openProbe): number {
    const args = new Args(argv, { values: ["since"], booleans: ["apply", "dry-run"] });
    args.maxPositional(0);
    const since = args.str("since");
    const apply = args.bool("apply");
    if (apply && args.bool("dry-run")) throw new ToliError("scrub: --apply and --dry-run contradict each other");
    const redactor = loadRedactor();
    const { files, skipped } = scrubFiles(since === undefined ? null : sinceMs(since));
    const tally: Tally = { changed: 0, masked: 0, open: 0, failed: 0, unprobed: 0 };
    // Why the probe stopped answering; from then on no file is rewritten (fail closed).
    const probeState: { blind: string | null } = { blind: null };
    const isOpen = (file: string): boolean => {
        if (probeState.blind !== null) throw new ProbeFailed(probeState.blind);
        try {
            return probe(file);
        } catch (error) {
            probeState.blind = error instanceof Error ? error.message : "probe failed";
            throw new ProbeFailed(probeState.blind);
        }
    };
    const skip = apply ? "skipped" : "would skip";
    const openNote = (file: string): string =>
        `${skip} ${shown(file)}: open (another process holds it; run scrub again when that ends)`;
    for (const file of files) {
        try {
            const stat = lstatSync(file);
            if (stat.size > MAX_SCRUB_BYTES) {
                out(`skipped ${shown(file)}: over ${MAX_SCRUB_BYTES / 1024 / 1024} MB`);
                continue;
            }
            const original = readFileSync(file);
            const result = scrubbed(redactor, original.toString("latin1"));
            if (result.added === 0) continue;
            if (isOpen(file)) {
                out(openNote(file));
                tally.open += 1;
                continue;
            }
            if (!apply) out(`would scrub ${shown(file)}: ${result.added} masked`);
            else {
                const done = rewriteWithBackup(file, original, result.text, stat.size, stat.mtimeMs, () =>
                    isOpen(file),
                );
                if (done === "changed") {
                    out(`skipped ${shown(file)}: changed while it was read; run scrub again`);
                    continue;
                }
                if (done === "open") {
                    out(openNote(file));
                    tally.open += 1;
                    continue;
                }
                if (done === "backup-exists") {
                    out(
                        `skipped ${shown(file)}: ${shown(file)}${BACKUP_SUFFIX} already exists; restore or delete it first`,
                    );
                    continue;
                }
                out(
                    `scrubbed ${shown(file)}: ${result.added} masked (original kept as ${shown(file)}${BACKUP_SUFFIX})`,
                );
            }
            tally.changed += 1;
            tally.masked += result.added;
        } catch (error) {
            if (error instanceof ProbeFailed) tally.unprobed += 1;
            else {
                tally.failed += 1;
                out(`failed ${shown(file)}: ${errorClass(error)}; the file is untouched`);
            }
        }
    }
    if (skipped.length > 0)
        out(`skipped active runs, jobs and lead turns (run scrub again when they end): ${skipped.join(", ")}`);
    if (probeState.blind !== null)
        out(
            `${skip} ${tally.unprobed} file(s) with secrets: cannot tell whether another process has them open (${probeState.blind}); nothing is rewritten without that answer`,
        );
    const held = tally.open > 0 ? `, ${tally.open} open` : "";
    const failed = tally.failed > 0 ? `, ${tally.failed} failed` : "";
    out(
        apply
            ? `scrub: ${files.length} files read, ${tally.changed} scrubbed of secrets, ${tally.masked} values masked${held}${failed}; originals kept as *${BACKUP_SUFFIX} (mode 0600, they still hold the secrets: docs/redaction.md says how to restore or delete them)`
            : `scrub: ${files.length} files read, ${tally.changed} with secrets, ${tally.masked} values would be masked${held}${failed} (dry run, nothing written: \`bin/toli scrub --apply\` rewrites them, keeping each original as *${BACKUP_SUFFIX})`,
    );
    return tally.failed > 0 || tally.unprobed > 0 ? 1 : 0;
}
