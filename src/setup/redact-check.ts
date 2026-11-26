// doctor's redaction line (src/setup/doctor.ts, docs/redaction.md): whether the recent jawan run logs and session logs
// (the last week's, src/jawans/scrub-files.ts) hold secret-shaped values the redactor would mask. It names paths and
// counts only, never a value, and stops reading after a few seconds (newest files first). A warning: `bin/toli scrub`
// shows what would change and `bin/toli scrub --apply` fixes it.
import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { paths } from "../core/paths.ts";
import { loadRedactor, unreadableSecretPaths } from "../jawans/redact-config.ts";
import { scrubbed, scrubFiles } from "../jawans/scrub-files.ts";
import type { Check } from "./doctor.ts";

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const BUDGET_MS = 5_000;
/** A larger file is left to `bin/toli scrub`: the check reads each whole. */
const MAX_CHECK_BYTES = 20 * 1024 * 1024;
const NAMED = 5;

export function redactionChecks(now: number = Date.now(), budgetMs: number = BUDGET_MS): Check[] {
    const redactor = loadRedactor();
    const deadline = Date.now() + budgetMs;
    const hits: Array<{ path: string; count: number }> = [];
    let read = 0;
    let cutOff = false;
    for (const file of scrubFiles(now - RECENT_MS).files) {
        if (Date.now() > deadline) {
            cutOff = true;
            break;
        }
        if (statSync(file).size > MAX_CHECK_BYTES) continue;
        read += 1;
        const { added } = scrubbed(redactor, readFileSync(file).toString("latin1"));
        if (added > 0) hits.push({ path: relative(paths.root(), file), count: added });
    }
    const note = cutOff ? " (stopped reading at the time limit, newest files first)" : "";
    const checks: Check[] = [];
    const unreadable = unreadableSecretPaths();
    if (unreadable.length > 0)
        checks.push({
            level: "warn",
            name: "redaction",
            detail: `${unreadable.length} secrets file(s) or folder(s) could not be read, so their values are not masked: ${unreadable.slice(0, NAMED).join(", ")}`,
        });
    if (hits.length === 0) {
        checks.unshift({
            level: "ok",
            name: "redaction",
            detail: `no unredacted secrets in ${read} recent logs${note}`,
        });
        return checks;
    }
    const total = hits.reduce((sum, hit) => sum + hit.count, 0);
    const named = hits
        .slice(0, NAMED)
        .map((hit) => `${hit.path} (${hit.count})`)
        .join(", ");
    const more = hits.length > NAMED ? ` +${hits.length - NAMED} more` : "";
    checks.unshift({
        level: "warn",
        name: "redaction",
        detail: `${total} secret-shaped values unredacted in ${hits.length} recent logs: ${named}${more}; \`bin/toli scrub\` lists them (a dry run), \`bin/toli scrub --apply\` masks them and keeps the originals${note}`,
    });
    return checks;
}
