// `bin/toli migrate` step: a project's dev-stack containers to pause or stop during heavy builds once came from its
// notes' `## Local stack` section (`- Pause during builds: <names>`, `- Stop during builds: <names>`), read word by word,
// so prose around the names was taken for containers. They are now project settings (`bin/toli project set
// --pause-during-builds`, src/fleet/stack-pause.ts). This step moves a line that is a plain list of container names into
// the settings of a project that has none yet, and names each line it cannot move; toli never reads those lines again.
import { existsSync, readFileSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { loadProjects, type Project, updateProjects } from "../projects/projects.ts";
import { CONTAINER_NAME } from "../projects/set-flags.ts";

const SECTION = /^## Local stack\s*$/i;
const HEADING = /^## /;
const DECLARATION = /^\s*[-*]\s*(pause|stop) during builds\s*:\s*(.+?)\s*$/i;

/** A notes file's old build-pause lines: names from plain lists, and the lines that are not one, trimmed. */
export type LegacyStackLines = { pause: string[]; stop: string[]; unconverted: string[] };

/**
 * The `## Local stack` section's `- Pause during builds:` / `- Stop during builds:` lines: a line whose value is only
 * container names (commas or spaces between them, backticks dropped) gives its names; any other is `unconverted`.
 */
export function parseLegacyStackLines(notes: string): LegacyStackLines {
    const found: LegacyStackLines = { pause: [], stop: [], unconverted: [] };
    let inSection = false;
    for (const line of notes.split("\n")) {
        if (HEADING.test(line)) {
            inSection = SECTION.test(line);
            continue;
        }
        const match = inSection ? DECLARATION.exec(line) : null;
        if (match?.[1] === undefined || match[2] === undefined) continue;
        const names = match[2]
            .replaceAll("`", "")
            .split(/[\s,]+/)
            .filter((name) => name !== "");
        if (names.length === 0 || !names.every((name) => CONTAINER_NAME.test(name))) {
            found.unconverted.push(line.trim());
            continue;
        }
        const into = match[1].toLowerCase() === "stop" ? found.stop : found.pause;
        for (const name of names) if (!into.includes(name)) into.push(name);
    }
    return found;
}

const listed = (names: string[]): string => (names.length === 0 ? "nothing" : names.join(", "));

/** Whether `project` already names containers to pause or stop: its settings win, its notes are never moved again. */
const hasSettings = (project: Project): boolean =>
    (project.duringBuilds?.pause ?? []).length > 0 || (project.duringBuilds?.stop ?? []).length > 0;

/**
 * Move every project's plain-list notes lines into its settings (`apply`; else only say what would move); one line
 * per project moved and per line not moved.
 */
export function migrateBuildPauseLines(apply: boolean): string[] {
    const lines: string[] = [];
    const moves = new Map<string, LegacyStackLines>();
    for (const project of loadProjects()) {
        if (hasSettings(project)) continue;
        const file = paths.projectNotes(project.name);
        if (!existsSync(file)) continue;
        const found = parseLegacyStackLines(readFileSync(file, "utf8"));
        if (found.pause.length > 0 || found.stop.length > 0) {
            moves.set(project.name, found);
            const stop = found.stop;
            const pause = found.pause.filter((name) => !stop.includes(name));
            lines.push(
                `${project.name}: pause during builds ${listed(pause)}; stop during builds ${listed(stop)} ` +
                    `(${apply ? "moved" : "would move"} from its notes; toli no longer reads those lines)`,
            );
        }
        for (const line of found.unconverted)
            lines.push(
                `${project.name}: not moved, not a plain list of container names: \`${line}\`; set them with ` +
                    `bin/toli project set ${project.name} --pause-during-builds <names>`,
            );
    }
    if (apply && moves.size > 0)
        updateProjects((projects) => {
            for (const project of projects) {
                const found = moves.get(project.name);
                if (found === undefined || hasSettings(project)) continue;
                project.duringBuilds = { pause: found.pause, stop: found.stop };
            }
        });
    return lines;
}
