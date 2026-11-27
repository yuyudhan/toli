// What `bin/toli workspace prune` refuses to remove beyond unlanded commits and dirty files: a worktree git cannot
// remove safely, or one whose half-finished git operation lives only in its git directory (T1177).
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { git } from "../core/git.ts";

/** Per-worktree git state of an operation in progress, and what to call it. */
const OPERATIONS: readonly (readonly [string, string])[] = [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["sequencer", "cherry-pick or revert sequence"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["BISECT_LOG", "bisect"],
];

/**
 * Why the worktree at `path` (as git reports it) must stay though it is clean and pushed, or null. A path that is, or
 * runs through, a symlink stays: `git worktree remove` deletes what the link points at, outside the worktrees dir. A
 * merge, cherry-pick, revert, rebase or bisect in progress stays: its state is in the worktree's git directory and
 * `git status` can show clean. An unreadable git state stays, never counts as none.
 */
export function removalHazard(path: string): string | null {
    if (!existsSync(path)) return null;
    if (realpathSync(path) !== path) return "its path goes through a symlink";
    for (const [name, label] of OPERATIONS) {
        const located = git(path, ["rev-parse", "--git-path", name]);
        if (located.code !== 0) return `its git state is unreadable: ${(located.stderr || located.stdout).trim()}`;
        if (existsSync(resolve(path, located.stdout.trim()))) return `${label} in progress`;
    }
    return null;
}
