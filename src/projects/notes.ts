// Project notes (data/projects/<name>/notes.md): its `## Heading` sections, and the `## Holds` an owner put on
// release steps, which every unwatched run carries (docs/jobs.md "Owner holds").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { paths } from "../core/paths.ts";

/** Notes `## Heading` sections by lowercased heading text, each with its trimmed body. */
export function notesSections(notes: string): Map<string, string> {
    const result = new Map<string, string>();
    let heading: string | null = null;
    let body: string[] = [];
    const flush = (): void => {
        if (heading !== null) result.set(heading.toLowerCase(), body.join("\n").trim());
    };
    for (const line of notes.split("\n")) {
        const match = /^## (.+?)\s*$/.exec(line);
        if (match) {
            flush();
            heading = match[1] ?? "";
            body = [];
        } else body.push(line);
    }
    flush();
    return result;
}

/** The rule that keeps an unwatched run from ordering a release step an owner has held. */
export const HOLD_RULE =
    "- Never order or perform merge, tag, pin, promote or push on a project with an active hold in its notes; list it instead.";

/**
 * Each project's non-empty notes `## Holds` section under its notes path, each block led by a blank line; none when
 * no project holds anything. Every project with notes counts, registered here or not: a coordinator relays orders for
 * projects other machines build.
 */
export function projectHolds(): string[] {
    const dir = paths.projectsDataDir();
    const names = existsSync(dir) ? readdirSync(dir).sort() : [];
    return names.flatMap((name) => {
        const file = paths.projectNotes(name);
        if (!existsSync(file)) return [];
        const body = notesSections(readFileSync(file, "utf8")).get("holds");
        return body ? ["", `Holds (${relative(paths.root(), file)}):`, body] : [];
    });
}
