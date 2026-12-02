// Landed local branches of a project clone (T4579): after the task worktrees, `bin/toli workspace prune`
// (workspace-command.ts) deletes this machine's own branches whose content origin's main or working branch already
// holds, so they stop piling up and stop counting as unpushed work. Own branches: this machine's toli-made task
// branches (`toli/<machine>/...`, the project's `--task-branch` pattern, and the legacy `toli/<id>-...` only for a task
// in this machine's own task list) and its own `<project>/<machine>/...` work branches; never another machine's, nor
// the project's main, working, base, landing or release branches. A branch goes only when its tip is
// an ancestor of origin's copy of one of those, or when it holds no merge commit and `git cherry` finds an equivalent
// patch there for every one of its commits. Never one checked out in the clone or any worktree (dirty or clean), one
// a live task records, or one with a commit origin lacks. Each deleted branch is first saved as a verified bundle under
// data/projects/<p>/branch-bundles/, named by branch and sha, so `git fetch <bundle> refs/heads/<b>:refs/heads/<b>`
// restores it; the delete itself happens only at the checked tip.
import { mkdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { loadMachine } from "../core/config.ts";
import { checkoutDirty, git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { loadBacklog } from "../records/backlog.ts";
import { originDefault, refExists } from "./base-branch.ts";
import { branchPatternRegExp, escapeRegExp, isReleaseBranch, PLAIN_TASK_BRANCH } from "./commit-branch.ts";
import type { Project } from "./projects.ts";
import { DEFAULT_TASK_BRANCH } from "./strategy.ts";
import { gitWorktrees } from "./workspace.ts";
import { LIVE } from "./workspace-toggle.ts";

/** One prune outcome: `fields` for --json, `text` for the terminal and the log. */
export type PruneResult = { fields: string[]; text: string };

export function pruneResult(...fields: string[]): PruneResult {
    return { fields, text: fields.join("\t") };
}

/**
 * The branches work lands on, as origin names them: origin's default branch and the project's base, working and
 * landing branches. Only origin's copies count as landed; a local branch of the same name never does.
 */
export function landingBranches(project: Project, clone: string): string[] {
    const names = [originDefault(clone), project.baseBranch, project.branch, project.landing?.branch];
    return [...new Set(names.filter((name): name is string => typeof name === "string" && name !== ""))];
}

/** Captures a task id (`T12`) inside a task-branch pattern. */
const TASK_ID = "([Tt]\\d+)";

/**
 * Whether `branch` is one of this machine's own branches of the project that the prune may consider: `toli/<machine>/…`
 * and `<project>/<machine>/…` for this machine, the project's `--task-branch` pattern with this machine's name, and a
 * branch without a machine in its name (the legacy `toli/<id>-<slug>`, a pattern with no `<machine>`) only when its
 * task id is one of `ownTasks`, this machine's own tasks of the project. Another machine's branch is never one.
 */
function ownBranch(
    project: Project,
    machine: string,
    branch: string,
    landing: readonly string[],
    ownTasks: ReadonlySet<string>,
): boolean {
    if (landing.includes(branch) || isReleaseBranch(branch, project.releaseBranches)) return false;
    if (branch.startsWith(`toli/${machine}/`) || branch.startsWith(`${project.name}/${machine}/`)) return true;
    const parts = { project: escapeRegExp(project.name), machine: escapeRegExp(machine), id: TASK_ID, slug: ".+" };
    return [project.taskBranch ?? DEFAULT_TASK_BRANCH, PLAIN_TASK_BRANCH].some((pattern) => {
        const id = branchPatternRegExp(pattern, parts).exec(branch)?.[1];
        return id !== undefined && (pattern.includes("<machine>") || ownTasks.has(id.toUpperCase()));
    });
}

/** How `tip` landed on one of `targets` (origin refs), or null when it did not: the ref and a line saying how. */
function landedOn(clone: string, tip: string, targets: readonly string[]): { ref: string; how: string } | null {
    for (const ref of targets)
        if (git(clone, ["merge-base", "--is-ancestor", tip, ref]).code === 0)
            return { ref, how: `ancestor of ${shortRef(ref)}` };
    for (const ref of targets) {
        // `git cherry` passes over merge commits, so a branch holding one (a conflict resolution is work too) never
        // counts as patch-equivalent.
        const merges = git(clone, ["rev-list", "--merges", "--count", `${ref}..${tip}`]);
        if (merges.code !== 0 || merges.stdout.trim() !== "0") continue;
        const cherry = git(clone, ["cherry", ref, tip]);
        if (cherry.code !== 0) continue;
        const lines = cherry.stdout.split("\n").filter((line) => line !== "");
        if (lines.length > 0 && lines.every((line) => line.startsWith("- ")))
            return { ref, how: `every commit patch-equivalent on ${shortRef(ref)}` };
    }
    return null;
}

function shortRef(ref: string): string {
    return ref.replace(/^refs\/remotes\//, "");
}

/** Why the branch checked out at `path` stays: where, and whether that checkout has uncommitted changes. */
function checkedOutReason(path: string): string {
    let state: string;
    try {
        state = checkoutDirty(path) ? " with uncommitted changes" : "";
    } catch {
        state = " with unreadable git status";
    }
    return `checked out in ${relative(realpathSync(paths.root()), path) || "."}${state}`;
}

/**
 * Save `branch` at `tip` as a bundle under the project's data dir and verify it; returns its path. The bundle holds
 * only what origin's `landedRef` may lack: the commits past their merge base, or the tip commit alone when the branch
 * is an ancestor (git refuses an empty bundle); restoring it needs only that `landedRef` is fetched.
 */
function saveBundle(project: Project, clone: string, branch: string, tip: string, landedRef: string): string {
    const dir = join(paths.projectDataDir(project.name), "branch-bundles");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${branch.replaceAll("/", "__")}-${tip}.bundle`);
    const mergeBase = git(clone, ["merge-base", tip, landedRef]);
    let exclude = mergeBase.code === 0 ? mergeBase.stdout.trim() : null;
    if (exclude === tip) {
        const parent = git(clone, ["rev-parse", "--verify", "--quiet", `${tip}^`]);
        exclude = parent.code === 0 ? parent.stdout.trim() : null;
    }
    const created = git(clone, ["bundle", "create", file, `refs/heads/${branch}`, ...(exclude ? [`^${exclude}`] : [])]);
    if (created.code !== 0) throw new Error(`git bundle create failed: ${(created.stderr || created.stdout).trim()}`);
    const verified = git(clone, ["bundle", "verify", "--quiet", file]);
    if (verified.code !== 0)
        throw new Error(`git bundle verify failed: ${(verified.stderr || verified.stdout).trim()}`);
    return file;
}

/** Bundle, then delete `branch` only at `tip`; the outcome line names the bundle or why the branch stayed. */
function deleteBranch(
    project: Project,
    clone: string,
    branch: string,
    tip: string,
    landed: { ref: string; how: string },
): PruneResult {
    const id = `branch ${branch}`;
    let bundle: string;
    try {
        bundle = saveBundle(project, clone, branch, tip, landed.ref);
    } catch (error) {
        return pruneResult("kept", project.name, id, error instanceof Error ? error.message : String(error));
    }
    // Only at the checked tip: a commit added to the branch meanwhile keeps it.
    const deleted = git(clone, ["update-ref", "-d", `refs/heads/${branch}`, tip]);
    if (deleted.code !== 0)
        return pruneResult(
            "kept",
            project.name,
            id,
            `git update-ref -d failed: ${(deleted.stderr || deleted.stdout).trim()}`,
        );
    // Its upstream and other settings went with it in `git branch -D`; there may be none.
    git(clone, ["config", "--remove-section", `branch.${branch}`]);
    return pruneResult("deleted", project.name, id, landed.how, `bundle ${relative(paths.root(), bundle)}`);
}

/**
 * Delete (or, with `dryRun`, name) the project's landed own local branches; one outcome per own branch it looked at.
 * Reads origin's refs as they are: the caller fetches first.
 */
export function pruneLandedBranches(project: Project, dryRun: boolean): PruneResult[] {
    const clone = paths.projectDir(project.name);
    if (!isGitRepo(clone)) return [];
    const landing = landingBranches(project, clone);
    const targets = landing.map((name) => `refs/remotes/origin/${name}`).filter((ref) => refExists(clone, ref));
    if (targets.length === 0) return [];
    const machine = loadMachine().name;
    const worktrees = gitWorktrees(clone);
    const liveTasks = new Map<string, string>();
    const ownTasks = new Set<string>();
    for (const task of loadBacklog().tasks) {
        if (task.project !== project.name) continue;
        ownTasks.add(task.id.toUpperCase());
        if (LIVE.includes(task.status) && task.workspace?.branch)
            liveTasks.set(task.workspace.branch, `task ${task.id} is ${task.status}`);
    }
    const refs = git(clone, ["for-each-ref", "--format=%(refname:lstrip=2)%09%(objectname)", "refs/heads"]);
    if (refs.code !== 0)
        return [pruneResult("kept", project.name, "branches", `git for-each-ref failed: ${refs.stderr.trim()}`)];
    const results: PruneResult[] = [];
    for (const line of refs.stdout.split("\n")) {
        const [branch = "", tip = ""] = line.split("\t");
        if (branch === "" || !ownBranch(project, machine, branch, landing, ownTasks)) continue;
        const id = `branch ${branch}`;
        const holder = worktrees.find((worktree) => worktree.branch === branch);
        if (holder !== undefined) {
            results.push(pruneResult("kept", project.name, id, checkedOutReason(holder.path)));
            continue;
        }
        const live = liveTasks.get(branch);
        if (live !== undefined) {
            results.push(pruneResult("kept", project.name, id, live));
            continue;
        }
        const landed = landedOn(clone, tip, targets);
        if (landed === null) {
            const counted = git(clone, ["rev-list", "--count", tip, "--not", ...targets]);
            const count = counted.code === 0 ? Number(counted.stdout.trim()) : Number.NaN;
            const commits = Number.isNaN(count) ? "unknown commits" : `${count} commit${count === 1 ? "" : "s"}`;
            results.push(
                pruneResult("kept", project.name, id, `${commits} not on ${targets.map(shortRef).join(" or ")}`),
            );
            continue;
        }
        results.push(
            dryRun
                ? pruneResult("would delete", project.name, id, landed.how)
                : deleteBranch(project, clone, branch, tip, landed),
        );
    }
    return results;
}
