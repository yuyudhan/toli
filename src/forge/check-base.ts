// The base a gate's recipe checks against (T1635). A project's changed-only check (one that tests only what changed since
// its integration branch) needs to know where that range starts; toli hands it TOLI_CHECK_BASE, the merge base of the
// commit with origin's copy of the project's integration branch (`project set --integration-branch`, else the branch
// origin/HEAD names). Such a check's result depends on the base as much as on the files, so a sealed pass records the
// base and counts only for it (provenPass in src/forge/gate-record.ts).
import { git, mergeBase } from "../core/git.ts";
import { integrationRef } from "../fleet/landing-git.ts";
import { loadProjects } from "../projects/projects.ts";

/** Origin's copy of `project`'s integration branch in `dir`: its configured one, else origin/HEAD's target; or null. */
function integrationTip(project: string, dir: string): string | null {
    const branch = loadProjects().find((entry) => entry.name === project)?.landing?.branch;
    if (branch !== undefined) return integrationRef(branch);
    const target = git(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    return target.code === 0 && target.stdout.trim() !== "" ? target.stdout.trim() : null;
}

/**
 * The base a gate of `project` on commit `rev` (default HEAD) in `dir` checks against: the merge base of `rev` with
 * origin's copy of the project's integration branch, or null when that branch is unknown or shares no history with it.
 */
export function checkBase(project: string, dir: string, rev = "HEAD"): string | null {
    const tip = integrationTip(project, dir);
    return tip === null ? null : mergeBase(dir, rev, tip);
}
