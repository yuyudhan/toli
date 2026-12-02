// A running `bin/toli push` holds the checkout it pushes from for its whole run (T4675): its pre-push hook or gate
// tests that checkout's tree, for hours on a big project, and a release catch-up that merged into it meanwhile changed
// the tree under the check. The push writes `state/pushes/<pid>.json` before any hook or gate starts and removes it
// when it ends, however it ends; a record whose pid is gone (a killed push) holds nothing and is removed when read.
// checkoutHolder (src/projects/catch-up-hold.ts) reads it for the catch-up, `bin/toli push` and clone placement.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { currentBranch } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { now, pidAlive, readJson, writeJsonAtomic } from "../core/util.ts";
import { samePath } from "../projects/workspace.ts";

/** One running push: its process, project, checkout and the branch that checkout had checked out when it began. */
type PushHold = { pid: number; project: string; dir: string; branch: string | null; startedAt: string };

const holdFile = (pid: number): string => join(paths.pushHoldsDir(), `${pid}.json`);

/** Run `body`, the part of a push of `project` from `dir` that runs hooks and gates, with `dir` held for it. */
export async function holdCheckout<T>(project: string, dir: string, body: () => Promise<T>): Promise<T> {
    const file = holdFile(process.pid);
    const hold: PushHold = {
        pid: process.pid,
        project,
        dir,
        branch: currentBranch(dir),
        startedAt: now().toISOString(),
    };
    writeJsonAtomic(file, hold);
    try {
        return await body();
    } finally {
        rmSync(file, { force: true });
    }
}

/**
 * Who of the running pushes, never this process, holds checkout `dir`, or null: one pushing from `dir` while `dir`
 * is still on the branch it had when the push began (or either is a detached HEAD). A push from another checkout, or
 * one whose checkout has since moved to another branch, holds nothing here.
 */
export function pushHolder(dir: string): string | null {
    let names: string[];
    try {
        names = readdirSync(paths.pushHoldsDir());
    } catch {
        return null;
    }
    for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const file = join(paths.pushHoldsDir(), name);
        const hold = readJson<PushHold | null>(file, null);
        if (hold === null || hold.pid === process.pid) continue;
        if (!pidAlive(hold.pid)) {
            rmSync(file, { force: true });
            continue;
        }
        if (!samePath(hold.dir, dir)) continue;
        const head = currentBranch(dir);
        if (hold.branch !== null && head !== null && head !== hold.branch) continue;
        return `bin/toli push pid ${hold.pid} of ${hold.branch ?? "a detached HEAD"} works in it`;
    }
    return null;
}
