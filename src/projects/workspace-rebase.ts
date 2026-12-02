// `bin/toli workspace prepare <T-id> --rebase-to <branch> --new-branch` (T299): rebuild a task's own commits onto
// another base branch (a new nightly, say) on a fresh `<task branch>-r<n>` branch, and record that branch and base on
// the task. The rebuild runs in git's object store (`git merge-tree` per commit), so a conflict stops it before any
// branch, worktree or checkout changes. With `--drop-commits` (T1059) the new branch starts at `<branch>` and carries
// none of the task's commits: a later round that starts over (an earlier round's fix covered elsewhere). Either way the
// old task branch is never moved, deleted or pushed.
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { git, gitOk, nulPaths, treeSha } from "../core/git.ts";
import { addressName } from "../core/persona.ts";
import { run, ToliError, withLock } from "../core/util.ts";
import { loadBacklog, type TaskWorkspace, updateTask } from "../records/backlog.ts";
import { baseRef, refExists } from "./base-branch.ts";
import { excludeFromIndexing } from "./indexing.ts";
import { findProject, type Project, projectCloneDir } from "./projects.ts";
import { perTask } from "./strategy.ts";
import { followBranch } from "./task-branch.ts";
import { cloneHolders, dirty, gitWorktrees, holdersText, samePath, workspaceLock } from "./workspace.ts";
import { refuseWhileToggled } from "./workspace-toggle.ts";

/** What rebuildWorkspace did: the task's new workspace, the branch it left alone, and the commits it carried over. */
export type Rebuilt = { workspace: TaskWorkspace; from: string; commits: number };

/** The branch a rebuild of `branch` goes to: its stem (without a `-r<n>` suffix) plus the first free `-r<n>`, n ≥ 2. */
function nextBranch(clone: string, branch: string): string {
    const stem = branch.replace(/-r\d+$/, "");
    for (let n = 2; ; n++) {
        const candidate = `${stem}-r${n}`;
        if (!refExists(clone, `refs/heads/${candidate}`) && !refExists(clone, `refs/remotes/origin/${candidate}`))
            return candidate;
    }
}

/** The commits of `branch` that neither its old base (local or origin) nor `onto` has, oldest first. */
function ownCommits(clone: string, id: string, branch: string, base: string, onto: string): string[] {
    const bases = [`refs/heads/${base}`, `refs/remotes/origin/${base}`].filter((ref) => refExists(clone, ref));
    if (bases.length === 0)
        throw new ToliError(`cannot tell ${id}'s own commits: its base ${base} exists neither locally nor on origin`);
    const range = [branch, "--not", ...bases, onto];
    const merges = gitOk(clone, ["rev-list", "--min-parents=2", ...range]);
    if (merges !== "")
        throw new ToliError(
            `refusing to rebuild ${id}: ${branch} holds merge commits (${merges.split("\n").join(", ")}), which a ` +
                `rebuild would flatten; ask ${addressName()}`,
        );
    const commits = gitOk(clone, ["rev-list", "--reverse", "--topo-order", ...range]);
    if (commits === "") throw new ToliError(`nothing to rebuild: ${branch} has no commits of ${id}'s own`);
    return commits.split("\n");
}

/**
 * Replay `commits` onto `start` in the object store, keeping each commit's author and message; a commit whose change
 * the tip already holds is dropped. Returns the new tip and how many commits it carries; a conflict throws naming the
 * commit and its paths.
 */
function replay(
    clone: string,
    id: string,
    start: string,
    commits: string[],
    onto: string,
): { tip: string; carried: number } {
    let head = start;
    let carried = 0;
    for (const commit of commits) {
        const merged = git(clone, [
            "merge-tree",
            "--write-tree",
            "-z",
            "--name-only",
            "--no-messages",
            `--merge-base=${commit}^`,
            head,
            commit,
        ]);
        const [tree, ...conflicted] = nulPaths(merged.stdout);
        if (merged.code === 1)
            throw new ToliError(
                `refusing to rebuild ${id} onto ${onto}: ${gitOk(clone, ["show", "-s", "--format=%h %s", commit])} ` +
                    `conflicts in ${[...new Set(conflicted)].join(", ")}. Nothing changed: no branch was made and ` +
                    `the task's branch and checkout are as they were. Rebuild it by hand, or ask ${addressName()}.`,
            );
        if (merged.code !== 0 || tree === undefined)
            throw new ToliError(`git merge-tree failed for ${commit}: ${(merged.stderr || merged.stdout).trim()}`);
        if (tree === treeSha(clone, head)) continue;
        const [name, email, date] = gitOk(clone, [
            "show",
            "-s",
            "--format=%an%x00%ae%x00%ad",
            "--date=raw",
            commit,
        ]).split("\0");
        const made = run(["git", "-C", clone, "commit-tree", tree, "-p", head, "-F", "-"], {
            stdin: git(clone, ["show", "-s", "--format=%B", commit]).stdout,
            env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
        });
        if (made.code !== 0)
            throw new ToliError(`git commit-tree failed for ${commit}: ${(made.stderr || made.stdout).trim()}`);
        head = made.stdout.trim();
        carried++;
    }
    return { tip: head, carried };
}

/**
 * The checkout the task's new branch goes into, refused before anything changes when it holds uncommitted work or (a
 * branch-per-task clone) another live task holds the clone. Null for a worktree whose folder is gone.
 */
function checkoutOf(project: Project, id: string, clone: string, recorded: TaskWorkspace): string | null {
    const dir = recorded.strategy === "worktree-per-task" ? recorded.path : clone;
    if (!existsSync(dir)) return null;
    if (recorded.strategy === "worktree-per-task" && !gitWorktrees(clone).some((entry) => samePath(entry.path, dir)))
        throw new ToliError(`${dir} exists but is not a worktree of projects/${project.name}; move it aside first`);
    if (recorded.strategy === "branch-per-task") {
        const holders = cloneHolders(project.name, clone, recorded.branch ?? "", id);
        if (holders.length > 0)
            throw new ToliError(`refusing to switch projects/${project.name}: ${holdersText(holders)}`);
    }
    const changes = dirty(dir);
    if (changes !== "")
        throw new ToliError(
            `refusing to rebuild ${id}: ${dir} has uncommitted changes:\n${changes}\nLand or ask about them first; ` +
                "never stash or discard them.",
        );
    return dir;
}

/** Check `branch` out in the task's checkout (or a new worktree at `path`); on failure delete the branch just made. */
function checkOut(clone: string, dir: string | null, path: string, branch: string): void {
    if (dir === null) {
        mkdirSync(dirname(path), { recursive: true });
        excludeFromIndexing(dirname(path));
    }
    const result = dir === null ? git(clone, ["worktree", "add", path, branch]) : git(dir, ["switch", branch]);
    if (result.code === 0) return;
    git(clone, ["branch", "-D", branch]);
    throw new ToliError(`checking out ${branch} failed: ${(result.stderr || result.stdout).trim()}`);
}

/**
 * Rebuild task `taskId`'s own commits onto branch `onto` (fetched from origin first) on a fresh `<branch>-r<n>`
 * branch, or with `dropCommits` start that branch at `onto` carrying none of them, switch its workspace there and
 * record the new branch and base, under the project's workspace lock.
 */
export function rebuildWorkspace(taskId: string, onto: string, dropCommits = false): Rebuilt {
    const id = taskId.toUpperCase();
    const found = loadBacklog().tasks.find((entry) => entry.id === id);
    if (!found) throw new ToliError(`unknown task "${taskId}" (see \`bin/toli task list\`)`);
    const clone = projectCloneDir(found.project);
    return withLock(workspaceLock(found.project), () => {
        const project = findProject(found.project);
        const recorded = (loadBacklog().tasks.find((entry) => entry.id === id) ?? found).workspace;
        if (recorded === undefined || !perTask(recorded.strategy) || recorded.branch === null || recorded.base === null)
            throw new ToliError(
                `${id} has no task branch of its own to rebuild (workspace: ${recorded?.strategy ?? "none"}); ` +
                    "--rebase-to works on a branch-per-task or worktree-per-task task",
            );
        refuseWhileToggled(project, id);
        const checkout = checkoutOf(project, id, clone, recorded);
        const from =
            checkout === null ? recorded.branch : followBranch(checkout, recorded.branch, found, project).branch;
        if (!refExists(clone, `refs/heads/${from}`))
            throw new ToliError(`${id}'s branch ${from} does not exist in projects/${project.name}`);
        const ontoRef = baseRef(clone, onto);
        const start = gitOk(clone, ["rev-parse", `${ontoRef}^{commit}`]);
        const { tip, carried } = dropCommits
            ? { tip: start, carried: 0 }
            : replay(clone, id, start, ownCommits(clone, id, from, recorded.base, ontoRef), onto);
        const branch = nextBranch(clone, from);
        const made = git(clone, ["branch", "--no-track", branch, tip]);
        if (made.code !== 0) throw new ToliError(`git branch ${branch} failed: ${(made.stderr || made.stdout).trim()}`);
        checkOut(clone, checkout, recorded.path, branch);
        const workspace: TaskWorkspace = { strategy: recorded.strategy, path: recorded.path, branch, base: onto };
        updateTask(id, (entry) => {
            entry.workspace = workspace;
        });
        return { workspace, from, commits: carried };
    });
}
