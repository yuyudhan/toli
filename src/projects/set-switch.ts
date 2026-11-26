// `bin/toli project set --branch`: switch the project's clone to the branch just recorded.
import { currentBranch, git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { withLock } from "../core/util.ts";
import { refExists } from "./base-branch.ts";
import { cloneHolders, dirty, holdersText, workspaceLock } from "./workspace.ts";

/**
 * After `--branch <b>`: switch the clone (or linked checkout) to <b> when it is clean and no live task holds it,
 * creating a local branch tracking origin/<b> when only origin has it. Otherwise it stays where it is and the note
 * names the command that switches it; the branch is recorded either way. Never fetches, stashes or creates <b>.
 * Runs under the workspace lock `workspace prepare` takes, so it cannot race a task switching the same clone.
 */
export function switchClone(name: string, branch: string): string | null {
    const dir = paths.projectDir(name);
    if (!isGitRepo(dir)) return null;
    return withLock(workspaceLock(name), () => {
        const from = currentBranch(dir);
        if (from === branch) return null;
        const on = from ?? "a detached HEAD";
        const switchCommand = `git -C ${dir} switch ${branch}`;
        const stays = (reason: string, how = `switch it when that is settled: ${switchCommand}`) =>
            `projects/${name} is still on ${on}: ${reason}; ${how}`;
        const holders = cloneHolders(name, dir, branch);
        if (holders.length > 0) return stays(holdersText(holders));
        if (dirty(dir) !== "") return stays("it has uncommitted changes");
        const local = refExists(dir, `refs/heads/${branch}`);
        if (!local && !refExists(dir, `refs/remotes/origin/${branch}`))
            return stays(
                `branch ${branch} exists neither locally nor on origin`,
                `fetch and switch to it (git -C ${dir} fetch origin ${branch} && ${switchCommand}), ` +
                    `or create it from ${from ?? "the current commit"}: git -C ${dir} switch -c ${branch}`,
            );
        const result = git(dir, local ? ["switch", branch] : ["switch", "-c", branch, "--track", `origin/${branch}`]);
        if (result.code !== 0) return stays(`git switch failed: ${(result.stderr || result.stdout).trim()}`);
        return `projects/${name}: switched from ${on} to ${branch}${local ? "" : ` (tracking origin/${branch})`}`;
    });
}
