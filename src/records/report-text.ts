// The report text a delegated task's update carries (src/records/delegation-report.ts): its report file, redacted and
// cut to REPORT_LIMIT. A clipped report keeps its outcome lines (`Verdict:` of a verifier, `Result:` of a jawan)
// first, so a long header never pushes the outcome out of what the delegator reads and saves.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { paths } from "../core/paths.ts";
import { redactText } from "../jawans/redact-config.ts";
import type { Task } from "./backlog.ts";

const REPORT_LIMIT = 4000;
const TRUNCATED = "\n[... truncated; full report on the owner]";
const OUTCOME = /^(Verdict|Result):/;

/** `task`'s report file as an update carries it, or null when it has none on disk. */
export function reportText(task: Task): string | null {
    if (task.report === undefined) return null;
    const path = isAbsolute(task.report) ? task.report : join(paths.root(), task.report);
    if (!existsSync(path)) return null;
    const text = redactText(readFileSync(path, "utf8")).trimEnd();
    return text.length <= REPORT_LIMIT ? text : clipReport(text);
}

/** `text` cut to REPORT_LIMIT plus the truncation marker: its outcome lines first, as many as fit, then the rest's head. */
function clipReport(text: string): string {
    let carried = "";
    const rest: string[] = [];
    for (const line of text.split("\n")) {
        if (OUTCOME.test(line) && carried.length + line.length + 1 <= REPORT_LIMIT) carried += `${line}\n`;
        else rest.push(line);
    }
    return `${carried}${rest.join("\n").slice(0, REPORT_LIMIT - carried.length)}${TRUNCATED}`;
}
