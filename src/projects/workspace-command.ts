// `bin/toli workspace prepare|list|prune`: the CLI over src/projects/workspace.ts. `prune` removes finished task
// worktrees and never one that holds unlanded work (uncommitted or untracked files, or commits on no base ref and not
// on the task's origin branch as fetched by that same prune, in the worktree or in any of its submodules), nor one
// `removalHazard` names; then it deletes the landed local branches branch-prune.ts finds. The tick starts it in the
// background every PRUNE_HOURS.
import { spawn as spawnChild } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Args } from "../core/args.ts";
import { bunCommand } from "../core/bun-argv.ts";
import { git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, readJson, run, ToliError, withLock, writeJsonAtomic } from "../core/util.ts";
import { activeRuns, type JawanRun } from "../jawans/runs.ts";
import { agentReportRunning, nativeAgent } from "../records/agents.ts";
import { loadBacklog, type Task, type TaskWorkspace } from "../records/backlog.ts";
import { staleTaskMinutes } from "../records/stale.ts";
import { landingBranches, type PruneResult, pruneLandedBranches, pruneResult } from "./branch-prune.ts";
import { findProject, loadProjects, type Project } from "./projects.ts";
import { gitWorktrees, prepareWorkspace, samePath, unmergedCount } from "./workspace.ts";
import { adoptBranch } from "./workspace-adopt.ts";
import { plural, removalHazard, submoduleCheck } from "./workspace-hazard.ts";
import { rebuildWorkspace } from "./workspace-rebase.ts";

/** How often the tick starts `workspace prune` (each one fetches every project's landing branches). */
export const PRUNE_HOURS = 6;

/** Total bound on one prune's fetches from origin, across all refspecs. */
const FETCH_TIMEOUT_MS = 60_000;

export type WorktreeEntry = {
    project: string;
    task: string;
    status: Task["status"] | "unknown";
    path: string;
    branch: string | null;
    base: string | null;
    /** The worktree's checked-out commit; null when it has none (missing or broken worktree). */
    head: string | null;
    /** Commits reachable from the worktree's HEAD but from no base ref (local or origin); null when unknowable. */
    unmerged: number | null;
    /** Changed and untracked, non-ignored files (`git status --porcelain --untracked-files=all` entries). */
    dirtyFiles: number;
};

/** Changed and untracked, non-ignored files in a worktree; -1 when git cannot read it (treated as unlanded). */
function dirtyFileCount(worktree: string): number {
    if (!existsSync(worktree)) return 0;
    const status = git(worktree, ["status", "--porcelain", "--untracked-files=all"]);
    if (status.code !== 0) return -1;
    return status.stdout.split("\n").filter((line) => line !== "").length;
}

/** A task worktree under a project's worktrees dir, with its backlog task (if any); no per-worktree git reads. */
type TaskWorktree = {
    project: string;
    clone: string;
    root: string;
    id: string;
    /** The path git reports (symlinks resolved). */
    gitPath: string;
    branch: string | null;
    task: Task | undefined;
};

function selectedProjects(projectFilter: string | undefined): Project[] {
    return projectFilter === undefined ? loadProjects() : [findProject(projectFilter)];
}

function taskWorktrees(projectFilter: string | undefined): TaskWorktree[] {
    const projects = selectedProjects(projectFilter);
    const tasks = new Map(loadBacklog().tasks.map((task) => [task.id, task]));
    const found: TaskWorktree[] = [];
    for (const project of projects) {
        const clone = paths.projectDir(project.name);
        const root = paths.worktreesDir(project.name);
        if (!isGitRepo(clone) || !existsSync(root)) continue;
        const realRoot = realpathSync(root);
        for (const worktree of gitWorktrees(clone)) {
            if (dirname(worktree.path) !== realRoot && dirname(worktree.path) !== root) continue;
            const id = basename(worktree.path);
            found.push({
                project: project.name,
                clone,
                root,
                id,
                gitPath: worktree.path,
                branch: worktree.branch,
                task: tasks.get(id),
            });
        }
    }
    return found;
}

/**
 * Whether the task's origin branch holds `sha`, as fetched by this same prune: `fetched` names only the branches whose
 * fetch succeeded, so an unreachable origin, a timeout, or a branch deleted on origin leaves no stale tracking ref to
 * trust.
 */
function pushedToOrigin(worktree: TaskWorktree, sha: string, fetched: ReadonlySet<string>): boolean {
    if (worktree.branch === null || !fetched.has(fetchKey(worktree.clone, worktree.branch))) return false;
    const tracking = `refs/remotes/origin/${worktree.branch}`;
    return git(worktree.clone, ["merge-base", "--is-ancestor", sha, tracking]).code === 0;
}

function worktreeEntry(worktree: TaskWorktree): WorktreeEntry {
    const base = worktree.task?.workspace?.base ?? null;
    const head = existsSync(worktree.gitPath) ? git(worktree.gitPath, ["rev-parse", "--verify", "HEAD"]) : null;
    const sha = head !== null && head.code === 0 ? head.stdout.trim() : null;
    return {
        project: worktree.project,
        task: worktree.id,
        status: worktree.task?.status ?? "unknown",
        path: join(worktree.root, worktree.id),
        branch: worktree.branch,
        base,
        head: sha,
        unmerged: sha === null || base === null ? null : unmergedCount(worktree.clone, sha, base),
        dirtyFiles: dirtyFileCount(worktree.gitPath),
    };
}

function entryLine(entry: WorktreeEntry): string {
    const merged =
        entry.unmerged === null ? "merged: unknown" : entry.unmerged === 0 ? "merged" : `unmerged ${entry.unmerged}`;
    return [
        `${entry.project}/${entry.task}`,
        entry.status,
        entry.branch ?? "(detached)",
        entry.base === null ? "base ?" : `base ${entry.base}`,
        merged,
        entry.dirtyFiles === 0 ? "clean" : "dirty",
        relative(paths.root(), entry.path),
    ].join("\t");
}

/**
 * The unlanded work in a worktree, or null when it has none: uncommitted or untracked files, or commits that neither a
 * base ref (local or origin) nor, when `pushed`, the task's freshly fetched origin branch contains. Unknown counts (no
 * base ref, unreadable status) count as unlanded, never as clean, unless the commits are `pushed`.
 */
function unlandedWork(entry: WorktreeEntry, pushed: boolean): string | null {
    if ((entry.unmerged === 0 || pushed) && entry.dirtyFiles === 0) return null;
    const commits =
        entry.unmerged === null
            ? `unknown unlanded commits (${entry.base === null ? "no recorded base branch" : `no ${entry.base} ref`})`
            : plural(entry.unmerged, "unlanded commit");
    const files = entry.dirtyFiles < 0 ? "unreadable git status" : plural(entry.dirtyFiles, "dirty file");
    return `${relative(paths.root(), entry.path)}: ${commits} / ${files}`;
}

/**
 * Remove one worktree that `pruneOne` found finished and free of unlanded work. Landed on its base: its branch goes
 * too, at that tip only, unless another worktree has it checked out. Otherwise the commits are on origin and the
 * branch stays: nothing but the worktree is removed. `dryRun` only names it.
 */
function removeWorktree(entry: WorktreeEntry, head: string, submodules: boolean, dryRun: boolean): PruneResult {
    const id = `${entry.project}/${entry.task}`;
    const clone = paths.projectDir(entry.project);
    const landed = entry.unmerged === 0;
    const reason = landed ? `landed on ${entry.base}` : "pushed to origin";
    if (dryRun) return pruneResult("would remove", id, reason);
    // Plain `git worktree remove` refuses a locked worktree, or one that gained changes or untracked files since the
    // check. It also refuses any worktree with submodules, whose work it cannot see: there one `--force` passes that,
    // only after submoduleCheck found every submodule clean and pushed, and git still refuses a locked worktree.
    const removed = git(clone, ["worktree", "remove", ...(submodules ? ["--force"] : []), entry.path]);
    if (removed.code !== 0)
        return pruneResult("kept", id, `git worktree remove failed: ${(removed.stderr || removed.stdout).trim()}`);
    if (entry.branch === null) return pruneResult("removed", id, reason);
    if (!landed) return pruneResult("removed", id, reason, `branch ${entry.branch} kept`);
    const holder = gitWorktrees(clone).find((worktree) => worktree.branch === entry.branch);
    if (holder !== undefined)
        return pruneResult("removed", id, reason, `branch ${entry.branch} kept: checked out in ${holder.path}`);
    // Only at the checked tip: a commit added to the branch meanwhile keeps it.
    const deleted = git(clone, ["update-ref", "-d", `refs/heads/${entry.branch}`, head]);
    return pruneResult(
        "removed",
        id,
        reason,
        deleted.code === 0
            ? `branch ${entry.branch} deleted (was ${head.slice(0, 12)})`
            : `branch ${entry.branch} kept: ${(deleted.stderr || deleted.stdout).trim()}`,
    );
}

/** The task statuses whose worktree prune may remove: the task is over. */
const FINISHED: readonly Task["status"][] = ["done", "dropped"];

/**
 * Why a task worktree stays whatever its git state, or null when its task is over and no jawan works on it: no task by
 * its id in the backlog, a task not done or dropped (queued, active, held), a `bin/toli spawn` run of the task or in
 * the worktree still queued or running, or the task's native subagent whose own report says it still runs (a jawan
 * may mark its task done before it stops). Every prune runs this one check, with or without --project (T1144).
 */
function taskHold(worktree: TaskWorktree, runs: readonly JawanRun[], at: Date): string | null {
    const task = worktree.task;
    if (task === undefined) return "no task with this id in the backlog";
    if (!FINISHED.includes(task.status)) return `task is ${task.status}`;
    const live = runs.find((entry) => entry.task === task.id || samePath(entry.cwd, worktree.gitPath));
    if (live !== undefined) return `jawan run ${live.id} is ${live.status}`;
    if (nativeAgent(task) && agentReportRunning(task.agent, at, staleTaskMinutes()))
        return `jawan ${task.agent} still runs`;
    return null;
}

/**
 * Prune one worktree, at `path` as git reports it: never one `taskHold` keeps, holding unlanded work, a
 * `removalHazard`, or work in its submodules (no flag skips this). `pushed`: this prune's fetch of the task's origin
 * branch succeeded and that branch holds HEAD.
 */
function pruneOne(entry: WorktreeEntry, hold: string | null, pushed: boolean, path: string, dryRun: boolean) {
    const id = `${entry.project}/${entry.task}`;
    if (hold !== null) return pruneResult("kept", id, hold);
    if (entry.head === null) return pruneResult("kept", id, "no checked-out commit to check");
    const unlanded = unlandedWork(entry, pushed);
    if (unlanded !== null) return { fields: ["kept", id, unlanded], text: `kept: ${unlanded}` };
    const hazard = removalHazard(path);
    if (hazard !== null) return pruneResult("kept", id, hazard);
    const modules = submoduleCheck(path);
    if (modules.hazard !== null) return pruneResult("kept", id, modules.hazard);
    return removeWorktree(entry, entry.head, modules.present, dryRun);
}

function fetchKey(clone: string, branch: string): string {
    return `${clone}\0${branch}`;
}

/**
 * Refresh origin's view (best effort) of each base branch, so merges done on the forge count, of each finished
 * task's branch, so a task branch pushed from anywhere counts, and of each project's `landing` branches, for the
 * landed-branch prune. All fetches together stay within `FETCH_TIMEOUT_MS`; those the bound cuts off count as failed.
 * Returns the task branches (`fetchKey`) whose fetch succeeded: only those may count as pushed. Reads only the
 * backlog's records and git's worktree list: each worktree's own git state is read after the fetch.
 */
function fetchOrigin(worktrees: TaskWorktree[], landing: { clone: string; branch: string }[]): Set<string> {
    // Keyed by clone and refspec; `branch` is the task branch a refspec fetches, null for a base.
    const wanted = new Map<string, { clone: string; refspec: string; branch: string | null }>();
    for (const worktree of worktrees) {
        const base = worktree.task?.workspace?.base ?? null;
        if (base !== null)
            wanted.set(fetchKey(worktree.clone, base), { clone: worktree.clone, refspec: base, branch: null });
        const finished = worktree.task !== undefined && FINISHED.includes(worktree.task.status);
        if (!finished || worktree.branch === null) continue;
        const refspec = `+refs/heads/${worktree.branch}:refs/remotes/origin/${worktree.branch}`;
        wanted.set(fetchKey(worktree.clone, refspec), { clone: worktree.clone, refspec, branch: worktree.branch });
    }
    for (const { clone, branch } of landing)
        wanted.set(fetchKey(clone, branch), { clone, refspec: branch, branch: null });
    const fetched = new Set<string>();
    const deadline = Date.now() + FETCH_TIMEOUT_MS;
    // One refspec per fetch: a branch origin lacks fails its own fetch only.
    for (const { clone, refspec, branch } of wanted.values()) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const result = run(["git", "-C", clone, "fetch", "--quiet", "origin", refspec], { timeoutMs: left });
        if (branch !== null && result.code === 0 && !result.timedOut) fetched.add(fetchKey(clone, branch));
    }
    return fetched;
}

function listCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"], values: ["project"] });
    args.maxPositional(0);
    const entries = taskWorktrees(args.str("project")).map(worktreeEntry);
    if (args.bool("json")) printJson(entries);
    else out(entries.length === 0 ? "no task worktrees" : entries.map(entryLine).join("\n"));
}

function pruneCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json", "dry-run"], values: ["project"] });
    args.maxPositional(0);
    const project = args.str("project");
    const dryRun = args.bool("dry-run");
    const projects = selectedProjects(project).filter((entry) => isGitRepo(paths.projectDir(entry.name)));
    const landing = projects.flatMap((entry) => {
        const clone = paths.projectDir(entry.name);
        return landingBranches(entry, clone).map((branch) => ({ clone, branch }));
    });
    const fetched = fetchOrigin(taskWorktrees(project), landing);
    // Read after the fetch, like each worktree's git state: a task or run may change meanwhile.
    const runs = activeRuns();
    const at = now();
    const results = taskWorktrees(project).map((worktree) => {
        const hold = taskHold(worktree, runs, at);
        const entry = worktreeEntry(worktree);
        const pushed = entry.head !== null && entry.unmerged !== 0 && pushedToOrigin(worktree, entry.head, fetched);
        return pruneOne(entry, hold, pushed, worktree.gitPath, dryRun);
    });
    // After the worktrees: a branch a removed worktree had checked out is free to go now.
    results.push(...projects.flatMap((entry) => pruneLandedBranches(entry, dryRun)));
    if (args.bool("json")) printJson(results.map((result) => result.fields));
    else out(results.length === 0 ? "nothing to prune" : results.map((result) => result.text).join("\n"));
}

/**
 * Called by the tick: when no prune started in the last PRUNE_HOURS, start `bin/toli workspace prune` detached
 * (`--dry-run` under TOLI_DRY_RUN; one line per action in logs/workspace-prune.log) and return at once.
 */
export function startDueWorkspacePrune(dryRun: boolean, at: Date = now()): string | null {
    if (!loadProjects().some((entry) => isGitRepo(paths.projectDir(entry.name)))) return null;
    const due = withLock(paths.lock("workspace-prune"), () => {
        const last = Date.parse(readJson<{ lastRun?: string }>(paths.workspacePruneState(), {}).lastRun ?? "");
        if (Number.isFinite(last) && at.getTime() - last < PRUNE_HOURS * 3_600_000) return false;
        writeJsonAtomic(paths.workspacePruneState(), { lastRun: at.toISOString() });
        return true;
    });
    if (!due) return null;
    mkdirSync(paths.logsDir(), { recursive: true });
    const log = openSync(paths.workspacePruneLog(), "a");
    try {
        writeSync(log, `${at.toISOString()} workspace prune${dryRun ? " --dry-run" : ""} started by the tick\n`);
        const argv = [paths.codeBin(), "workspace", "prune", ...(dryRun ? ["--dry-run"] : [])];
        const child = spawnChild(...bunCommand(argv), {
            cwd: paths.root(),
            detached: true,
            stdio: ["ignore", log, log],
            env: process.env,
        });
        child.unref();
        return `workspace prune: started in the background (pid ${child.pid ?? "unknown"}, log ${paths.workspacePruneLog()})`;
    } finally {
        closeSync(log);
    }
}

function workspaceLine(workspace: TaskWorkspace): string {
    return `${workspace.strategy}: ${workspace.path} on ${workspace.branch ?? "(detached)"}${workspace.base === null ? "" : ` from ${workspace.base}`}${workspace.pinned === true ? " (pinned)" : ""}`;
}

/**
 * `--rebase-to <branch> --new-branch [--drop-commits]`: rebuild the task's commits onto `branch` on a fresh branch
 * (T299), or start that branch at `branch` without them (T1059).
 */
function rebuildCommand(args: Args, taskId: string, onto: string | undefined): void {
    if (onto === undefined || !args.bool("new-branch"))
        throw new ToliError(
            "--rebase-to <branch> and --new-branch go together (--drop-commits needs both): the rebuild goes to a " +
                "fresh branch and never rewrites the old one",
        );
    if (args.bool("reset") || args.bool("same-branch"))
        throw new ToliError("--rebase-to goes without --reset and --same-branch");
    const drop = args.bool("drop-commits");
    const rebuilt = rebuildWorkspace(taskId, onto, drop);
    if (args.bool("json")) printJson(rebuilt);
    else
        out(
            `${workspaceLine(rebuilt.workspace)}\n${
                drop
                    ? `started ${rebuilt.workspace.branch} at ${onto} with none of ${rebuilt.from}'s commits`
                    : `rebuilt ${plural(rebuilt.commits, "commit")} of ${rebuilt.from} onto ${onto}`
            }; ${rebuilt.from} is untouched`,
        );
}

function prepareCommand(argv: string[]): void {
    const args = new Args(argv, {
        booleans: ["json", "reset", "same-branch", "new-branch", "drop-commits"],
        values: ["rebase-to", "adopt-branch"],
    });
    args.maxPositional(1);
    const taskId = args.pos(0, "task id");
    const onto = args.str("rebase-to");
    const adopt = args.str("adopt-branch");
    const rebuild = onto !== undefined || args.bool("new-branch") || args.bool("drop-commits");
    if (adopt !== undefined && (rebuild || args.bool("reset") || args.bool("same-branch")))
        throw new ToliError("--adopt-branch goes alone: it records the branch the task's workspace is on, moving none");
    if (rebuild) {
        rebuildCommand(args, taskId, onto);
        return;
    }
    const workspace =
        adopt !== undefined
            ? adoptBranch(taskId, adopt)
            : prepareWorkspace(taskId, { reset: args.bool("reset"), sameBranch: args.bool("same-branch") });
    if (args.bool("json")) printJson(workspace);
    else out(workspaceLine(workspace));
}

const USAGE =
    "usage: toli workspace prepare <T-id> [--reset | --same-branch | --rebase-to <branch> --new-branch " +
    "[--drop-commits] | --adopt-branch <branch>] | list [--project p] | prune [--project p] [--dry-run]";

/**
 * `toli workspace prepare <T-id> [--reset | --same-branch | --rebase-to <branch> --new-branch [--drop-commits] |
 * --adopt-branch <branch>] [--json]` | `list [--project p] [--json]` | `prune [--project p] [--dry-run] [--json]`.
 */
export function workspaceCommand(argv: string[]): void {
    const [sub, ...rest] = argv;
    if (sub === "prepare") prepareCommand(rest);
    else if (sub === "list") listCommand(rest);
    else if (sub === "prune") pruneCommand(rest);
    else throw new ToliError(USAGE);
}
