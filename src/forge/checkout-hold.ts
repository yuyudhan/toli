// A running `bin/toli push` or gate runner holds the checkout it tests for its whole run (T4675, T4680): a pre-push hook
// or gate recipe tests that checkout's tree, for hours on a big project, and a release catch-up that merged into it
// meanwhile changed the tree under the check. Each writes `state/checkout-holds/<pid>.json` before any hook or recipe
// starts and removes it when it ends, however it ends; a record whose process is gone (a killed push), or whose pid
// the system has since handed to a process started later, holds nothing and is removed when read. checkoutHolder
// (src/projects/catch-up-hold.ts) reads it for the catch-up, `bin/toli push` and clone placement.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { currentBranch } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { readJson, writeJsonAtomic } from "../core/util.ts";
import { recordedState } from "../jawans/stop.ts";
import { samePath } from "../projects/workspace.ts";

/** What holds a checkout: a `bin/toli push` or a gate's runner. */
export type HoldKind = "push" | "gate";

export const HOLD_KINDS: readonly HoldKind[] = ["push", "gate"];

/**
 * One running hold: its kind, process (pid and when it started, by the real clock), project, checkout and the branch
 * that checkout had checked out when it began.
 */
type CheckoutHold = {
    kind: HoldKind;
    pid: number;
    startedAt: string;
    project: string;
    dir: string;
    branch: string | null;
};

const holdFile = (pid: number): string => join(paths.checkoutHoldsDir(), `${pid}.json`);

/** Run `body`, the part of a push or gate of `project` that tests `dir`'s tree, with `dir` held for it. */
export async function holdCheckout<T>(
    kind: HoldKind,
    project: string,
    dir: string,
    body: () => Promise<T>,
): Promise<T> {
    const file = holdFile(process.pid);
    const hold: CheckoutHold = {
        kind,
        pid: process.pid,
        startedAt: new Date(performance.timeOrigin).toISOString(),
        project,
        dir,
        branch: currentBranch(dir),
    };
    writeJsonAtomic(file, hold);
    try {
        return await body();
    } finally {
        rmSync(file, { force: true });
    }
}

/**
 * Who of the running holds of `kinds`, never this process's, holds checkout `dir`, or null: one testing `dir` while
 * `dir` is still on the branch it had when the hold began (or either is a detached HEAD). A hold of another checkout,
 * or one whose checkout has since moved to another branch, holds nothing here. A hold whose process provably no longer
 * runs (gone, or its pid now another process's, by when that process started: recordedState) is removed; one `ps`
 * cannot check still holds.
 */
export function runningHolder(dir: string, kinds: readonly HoldKind[] = HOLD_KINDS): string | null {
    let names: string[];
    try {
        names = readdirSync(paths.checkoutHoldsDir());
    } catch {
        return null;
    }
    for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const file = join(paths.checkoutHoldsDir(), name);
        const hold = readJson<CheckoutHold | null>(file, null);
        if (hold === null || hold.pid === process.pid) continue;
        const spawnedAtMs = Date.parse(hold.startedAt);
        if (!Number.isFinite(spawnedAtMs) || recordedState({ pid: hold.pid, spawnedAtMs, command: [] }) === "gone") {
            rmSync(file, { force: true });
            continue;
        }
        if (!kinds.includes(hold.kind) || !samePath(hold.dir, dir)) continue;
        const head = currentBranch(dir);
        if (hold.branch !== null && head !== null && head !== hold.branch) continue;
        return `bin/toli ${hold.kind} pid ${hold.pid} of ${hold.branch ?? "a detached HEAD"} works in it`;
    }
    return null;
}
