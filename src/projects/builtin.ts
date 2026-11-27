// The built-in project: `toli` names toli's own checkout on every machine, with no `project add`, so toli's own bugs
// and setup work always have a task home (docs/reporting-bugs.md). Nothing is written to data/projects.json for it.
import { isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { ToliError } from "../core/util.ts";
import { findProject, loadProjects } from "./projects.ts";

/** The project every machine knows without `project add`: toli itself, its checkout the toli root. */
export const BUILTIN_PROJECT = "toli";

/**
 * Whether `name` is the built-in project: `toli` while no registered project has that name (a registered one takes
 * its place). A checkout of toli registered under another name keeps working under that name.
 */
export function isBuiltinProject(name: string): boolean {
    return name === BUILTIN_PROJECT && !loadProjects().some((project) => project.name === name);
}

/** `name` when it is a registered project or the built-in `toli`; throws for anything else. */
export function requireKnownProject(name: string): string {
    return isBuiltinProject(name) ? name : findProject(name).name;
}

/** Where a project's jawans work by default: the toli root for the built-in `toli`, else projects/<name>. */
export function projectCheckout(name: string): string {
    return isBuiltinProject(name) ? paths.root() : paths.projectDir(name);
}

/**
 * `toli` names toli's own checkout when no registered project has that name: its git root, else null (a registered
 * project). Throws when the toli root is not a git checkout.
 */
export function toliSelfCheckout(name: string): string | null {
    if (!isBuiltinProject(name)) return null;
    const root = paths.root();
    if (!isGitRepo(root)) throw new ToliError(`${root} is not a git checkout`);
    return root;
}
