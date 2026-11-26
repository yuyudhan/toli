// `bin/toli project import [--dir <dir>]`: register every git clone under `projects/` (or `<dir>`) that
// data/projects.json does not list yet, with this machine's defaults and its origin URL.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { now, out, ToliError } from "../core/util.ts";
import { loadProjects, newEntryDefaults, type Project, updateProjects } from "./projects.ts";

export function importClonesCommand(argv: string[]): void {
    const args = new Args(argv, { values: ["dir"] });
    args.maxPositional(0);
    const base = join(paths.root(), args.str("dir") ?? "projects");
    if (!existsSync(base)) throw new ToliError(`${base} does not exist`);
    const known = new Set(loadProjects().map((entry) => entry.name));
    const found: Project[] = [];
    const defaults = newEntryDefaults(undefined);
    for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || known.has(entry.name)) continue;
        const dir = join(base, entry.name);
        if (!isGitRepo(dir)) continue;
        const origin = git(dir, ["remote", "get-url", "origin"]);
        found.push({
            name: entry.name,
            url: origin.code === 0 ? origin.stdout.trim() : "",
            addedAt: now().toISOString(),
            ...defaults,
        });
    }
    updateProjects((projects) => {
        const present = new Set(projects.map((entry) => entry.name));
        projects.push(...found.filter((entry) => !present.has(entry.name)));
    });
    for (const entry of found) out(`imported ${entry.name}${entry.url ? ` (${entry.url})` : " (no origin)"}`);
    out(`${found.length} project${found.length === 1 ? "" : "s"} imported`);
}
