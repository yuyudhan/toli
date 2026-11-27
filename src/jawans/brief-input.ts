// A brief named on the command line (`--brief <file>`, or `--brief -` for stdin): `spawn`, `delegate` and `task add`
// read it here, byte for byte. toli never passes brief text through a shell, so a brief piped in from a quoted heredoc
// (`<<'EOF'`) keeps its backticks, `$(...)` and `$VARS` as text (docs/cli.md "Tasks").
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { readStdin, ToliError, writeTextAtomic } from "../core/util.ts";

export const BRIEF_HEADER = "TOLI_BRIEF v1";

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

/** A brief that is only a pointer is at most this many lines after its header, and this many characters. */
const POINTER_MAX_LINES = 2;
const POINTER_MAX_CHARS = 400;
/** How many pointers in a row are followed before the brief is refused as a loop. */
const POINTER_MAX_HOPS = 4;
/** An absolute path to a markdown file in a brief's text. */
const MD_PATH = /(?:^|[\s`'"(<])(\/[^\s`'"()<>]+\.md)\b/g;

/**
 * The one local path `brief` only points at (a harness pointer such as "Your brief is the file <path>", or "Read and
 * execute the brief at <path>"), else null: after its TOLI_BRIEF header the text is at most a couple of short lines
 * naming exactly one absolute `.md` path.
 */
function pointerTarget(brief: string): string | null {
    const lines = brief
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    if (lines[0] === BRIEF_HEADER) lines.shift();
    const rest = lines.join("\n");
    if (lines.length === 0 || lines.length > POINTER_MAX_LINES || rest.length > POINTER_MAX_CHARS) return null;
    const targets = new Set(Array.from(rest.matchAll(MD_PATH), (match) => match[1] ?? ""));
    return targets.size === 1 ? ([...targets][0] ?? null) : null;
}

/**
 * `brief` with a pointer followed: a brief whose whole text only points at another local brief file is replaced by
 * that file's text (following pointers in turn), so what goes to another machine is the brief itself, never a path
 * that exists only here. A pointer at a file that is not here, or a loop of pointers, is refused naming the fix.
 */
export function followBriefPointer(brief: string, source: string): { brief: string; followed: string[] } {
    const followed: string[] = [];
    let text = brief;
    for (let target = pointerTarget(text); target !== null; target = pointerTarget(text)) {
        const fix = `pass the brief's own text instead (--brief ${target} on the machine that has it, or --brief - with its text)`;
        if (followed.includes(target) || followed.length >= POINTER_MAX_HOPS)
            throw new ToliError(`${briefLabel(source)} is a loop of briefs that only point at each other: ${fix}`);
        if (!existsSync(target) || !statSync(target).isFile())
            throw new ToliError(
                `${briefLabel(source)} only points at ${target}, which is not a file on this machine: ${fix}`,
            );
        followed.push(target);
        text = readFileSync(target, "utf8");
    }
    return { brief: text, followed };
}

/**
 * Save `brief` as the task's brief file, data/projects/<project>/briefs/<id>.md (`task add --brief`): the file
 * re-dispatches and stale-task hints name (src/records/stale.ts briefPath). A refused brief adds no task, so callers
 * read it with readJawanBrief before the task exists and save it after.
 */
export function saveTaskBrief(project: string, id: string, brief: string): void {
    writeTextAtomic(join(paths.projectBriefsDir(project), `${id}.md`), brief);
}
