// The conflict-marker refusals of `bin/toli commit` (src/projects/commit.ts): markers left in a `--resolved` merge's
// conflicted paths, and whole conflicts in any other file a commit changes.
import { ToliError } from "../core/util.ts";
import type { Attempt } from "./commit-checks.ts";

/**
 * A line git writes around a merge conflict: a run of 7 or more of one marker character at the start of a line, then a
 * space (git's label) or the end of the line (`\r` too in a CRLF file). Git writes the start `<`, the diff3/zdiff3 base
 * `|`, the separator `=` and the end `>` of one conflict with the same length: 7 by default, longer for a conflict
 * nested in another (ort merges a rename/rename or rename/add path's contents twice, so the inner conflict's markers
 * are 8 long) or a `conflict-marker-size` attribute.
 */
const MARKER_LINE = /^(<{7,}|\|{7,}|={7,}|>{7,})(?: |\r?$)/gm;

/** Every conflict-marker-shaped line of `text`, in order. */
function markerLines(text: string): string[] {
    return [...text.matchAll(MARKER_LINE)].map((match) => match[1] ?? "");
}

/**
 * The first conflict marker left in `text`, null when none is. A `<`, `|` or `>` run is always one; a `=` run counts
 * only when the text also holds a `<` or `>` marker of the same length, so a Markdown or RST heading underlined with
 * `=` is not mistaken for git's separator, which never comes without them.
 */
export function conflictMarker(text: string): string | null {
    const lines = markerLines(text);
    const fences = new Set(lines.filter((line) => line[0] === "<" || line[0] === ">").map((line) => line.length));
    return lines.find((line) => line[0] !== "=" || fences.has(line.length)) ?? null;
}

/**
 * The start marker of the first whole conflict in `text` (a start, a separator and an end of the same length, in that
 * order, as git writes them), null when it holds none.
 */
function conflictBlock(text: string): string | null {
    const lines = markerLines(text);
    for (const [at, start] of lines.entries()) {
        if (start[0] !== "<") continue;
        const separator = lines.indexOf("=".repeat(start.length), at + 1);
        if (separator !== -1 && lines.includes(">".repeat(start.length), separator + 1)) return start;
    }
    return null;
}

/**
 * Refuse a resolved merge whose conflicted paths are not all named (`named`: whether the committer named a path) or
 * whose staged version still holds a conflict marker.
 */
export function checkResolved(attempt: Attempt, conflicts: string[], named: (file: string) => boolean): void {
    const unnamed = conflicts.filter((file) => !named(file));
    if (unnamed.length > 0)
        throw new ToliError(
            `refusing: --resolved, but conflicted ${unnamed.join(", ")} not named; name every resolved file after --`,
        );
    for (const file of conflicts) {
        const staged = attempt.git(["show", `:${file}`]);
        if (staged.code !== 0) continue; // resolved by deleting it
        const marker = conflictMarker(staged.stdout);
        if (marker !== null)
            throw new ToliError(`refusing: ${file} still has a merge conflict marker ${marker}; finish resolving it`);
    }
}

/**
 * Refuse a staged file among `files` (the paths the commit itself changes) that holds a whole conflict: a start, a
 * separator and an end marker of one length, in order. Conflicted paths of a merge get `checkResolved`'s stricter
 * check; this one catches markers from anywhere else (a stash pop, a rebase, a hand-copied hunk).
 */
export function checkConflictBlocks(attempt: Attempt, files: string[]): void {
    if (files.length === 0) return;
    // One pass over the private index finds the few text files with a start marker at all (-I skips binary ones).
    const found = attempt.git([
        "--literal-pathspecs",
        "grep",
        "--cached",
        "-l",
        "-z",
        "-I",
        "-e",
        "^<<<<<<<",
        "--",
        ...files,
    ]);
    if (found.code !== 0 && found.code !== 1)
        throw new ToliError(`git grep failed: ${(found.stderr || found.stdout).trim()}`);
    for (const file of found.stdout.split("\0").filter(Boolean)) {
        const start = conflictBlock(attempt.gitOk(["show", `:${file}`]));
        if (start !== null)
            throw new ToliError(
                `refusing: ${file} holds a merge conflict (${start}, ${"=".repeat(start.length)} and ${">".repeat(start.length)} lines); finish resolving it`,
            );
    }
}
