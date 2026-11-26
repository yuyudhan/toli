// A brief named on the command line (`--brief <file>`, or `--brief -` for stdin): `spawn`, `delegate` and `task add`
// read it here, byte for byte. toli never passes brief text through a shell, so a brief piped in from a quoted heredoc
// (`<<'EOF'`) keeps its backticks, `$(...)` and `$VARS` as text (docs/cli.md "Tasks").
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { readStdin, ToliError, writeTextAtomic } from "../core/util.ts";

const BRIEF_HEADER = "TOLI_BRIEF v1";

/** The `--brief` value that reads the brief from stdin. */
const BRIEF_FROM_STDIN = "-";

/** How messages name the brief: its path, or that it came on stdin. */
export function briefLabel(source: string): string {
    return source === BRIEF_FROM_STDIN ? "(stdin)" : source;
}

/** The brief's text, read literally from the file or, for `-`, from stdin; empty stdin is refused. */
export function readBriefText(source: string): string {
    if (source === BRIEF_FROM_STDIN) {
        const text = readStdin();
        if (text.trim() === "")
            throw new ToliError(
                "--brief -: nothing on stdin (pipe the brief in, e.g. from a quoted heredoc: --brief - <<'EOF')",
            );
        return text;
    }
    if (!existsSync(source) || !statSync(source).isFile()) throw new ToliError(`brief file not found: ${source}`);
    return readFileSync(source, "utf8");
}

/** readBriefText, refusing a brief whose first line is not the TOLI_BRIEF header jawans are told apart by. */
export function readJawanBrief(source: string): string {
    const brief = readBriefText(source);
    if ((brief.split("\n", 1)[0] ?? "").trim() !== BRIEF_HEADER)
        throw new ToliError(
            `the brief's first line must be "${BRIEF_HEADER}" (see docs/brief-template.md): ${briefLabel(source)}`,
        );
    return brief;
}

/**
 * Save `brief` as the task's brief file, data/projects/<project>/briefs/<id>.md (`task add --brief`): the file
 * re-dispatches and stale-task hints name (src/records/stale.ts briefPath). A refused brief adds no task, so callers
 * read it with readJawanBrief before the task exists and save it after.
 */
export function saveTaskBrief(project: string, id: string, brief: string): void {
    writeTextAtomic(join(paths.projectBriefsDir(project), `${id}.md`), brief);
}
