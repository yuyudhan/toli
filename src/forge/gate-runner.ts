// A gate's detached runner (`bin/toli gate runner <record>`, started by src/forge/gate.ts): it runs the recipe in one
// heavy-build slot and records the outcome. It outlives every caller (a hook timing out, ssh dropping, the starting
// process exiting): once every process waiting on the gate has been gone for CALLER_GRACE_MINUTES
// (src/forge/gate-caller.ts), a runner still waiting in line leaves it, but a recipe already running runs on to its
// end and records its result for `gate check` (T4418). Only a stall, a runaway or `gate stop` stops a running recipe.
import { appendFileSync } from "node:fs";
import { filesTree, gitOk, headSha, treeSha } from "../core/git.ts";
import { now, ToliError } from "../core/util.ts";
import { launchInScope, scopeFailedWarning } from "../fleet/build-slots.ts";
import { withCheckSlot } from "../fleet/check-slot.ts";
import type { Argv } from "../jawans/scope.ts";
import { holdCheckout } from "./checkout-hold.ts";
import { changesText, checkoutChanges } from "./gate.ts";
import { callerSlot, watchCallers } from "./gate-caller.ts";
import {
    type GateRecord,
    inProgress,
    logDecision,
    outcomeText,
    readRecord,
    recipeEstimateMs,
    sealPass,
    short,
    updateRecord,
} from "./gate-record.ts";
import { type RecipeRun, superviseRecipe } from "./gate-supervise.ts";

/** Record the outcome of the recipe run `run` in `entry`; a pass counts only on the very tree the gate is for. */
function recordOutcome(entry: GateRecord, run: RecipeRun): void {
    const { end, stopped, survivors, elapsedMs, slotWaitMs } = run;
    entry.endedAt = now().toISOString();
    entry.exitCode = end.code;
    entry.recipeMs = elapsedMs;
    entry.slotWaitMs = slotWaitMs;
    if (stopped !== null) {
        entry.status = stopped.status;
        entry.reason =
            survivors.length === 0 ? stopped.reason : `${stopped.reason}; pid ${survivors.join(", ")} outlived SIGKILL`;
    } else if (end.error !== undefined) {
        entry.status = "failed";
        entry.reason = `could not run it: ${end.error}`;
    } else if (end.signal !== null) {
        entry.status = "killed";
        entry.reason = `it was killed by ${end.signal}`;
    } else if (end.code !== 0) {
        entry.status = "failed";
    } else {
        // A pass counts only if the checkout still was exactly the tree when the gate ended: HEAD's, or with `files`
        // the checkout's files, uncommitted changes included.
        const head = headSha(entry.dir);
        const changes = entry.files === true ? null : checkoutChanges(entry.dir);
        const files = entry.files === true ? filesTree(entry.dir) : null;
        if (files !== null && files !== entry.tree) {
            entry.status = "failed";
            entry.reason = `the checkout's files changed while it ran (now tree ${short(files)}), so the pass may not hold for tree ${short(entry.tree)}`;
        } else if (files === null && treeSha(entry.dir) !== entry.tree) {
            entry.status = "failed";
            entry.reason = `HEAD moved to ${short(head)} (another tree) while it ran, so the pass may not hold for ${short(entry.tree)}`;
        } else if (changes !== null) {
            entry.status = "failed";
            entry.reason = `the checkout changed while it ran (${changesText(changes)}), so the pass may not hold for ${short(entry.sha)}`;
        } else {
            // A pass the runner cannot seal (an unsafe or broken state/gate-key) is no pass anyone can reuse.
            entry.status = "passed";
            try {
                sealPass(entry);
            } catch (error) {
                entry.status = "failed";
                entry.reason = `the pass could not be sealed: ${error instanceof Error ? error.message : String(error)}`;
            }
        }
    }
}

/** Record that the gate in `file` was stopped before its recipe ran, because `reason`. */
function recordNeverRan(file: string, reason: string): void {
    const final = updateRecord(file, (entry) => {
        if (!inProgress(entry.status)) return;
        entry.status = "killed";
        entry.endedAt = now().toISOString();
        entry.reason = `${reason}; its recipe never ran`;
    });
    logDecision(final, final.status, outcomeText(final));
}

/**
 * The detached runner: in one heavy-build slot (cargo via `just` too) and that slot's memory-capped systemd scope where
 * the host has one, run the recipe; stop it only when it stalls or runs away. Waiting in line, it leaves the line once
 * nothing waits on it any more; running, it runs on to its end, so the result is there for `gate check` and the lead
 * whichever process started it. While it waits in line, a caller that runs inside a slot and attached to it lends it
 * that slot (`callerSlot`, T2948): the caller only waits on the gate, so the gate runs there instead of waiting behind
 * it. A recipe whose scope systemd-run could not make never ran: it runs once more without the scope, after one
 * warning line. The runner holds the gate's checkout from start to end (`holdCheckout`, T4680): a release catch-up
 * never merges into the tree it tests.
 */
export async function runGateProcess(file: string): Promise<void> {
    const record = readRecord(file);
    if (record === null) throw new ToliError(`gate record ${file} is gone`);
    await holdCheckout("gate", record.project, record.dir, () => runRecipe(file, record));
}

/**
 * The commit a check on the checkout's files judges as the one they make: `record.sha` itself when those files are
 * exactly its tree and no merge is in progress (a clean checkout), else an unreferenced commit of the checked tree
 * (`record.tree`) on `record.sha` and the commits a `git merge` in progress merges, as `bin/toli commit` would make it
 * (git prunes it later). A recipe that judges committed content (a push gate reading `<base>..HEAD` or HEAD's index)
 * judges this commit instead of HEAD, so a commit that fixes what HEAD breaks is not refused by the check it fixes
 * (T5187).
 */
function candidateCommit(record: GateRecord): string {
    const merging = record.merging ?? [];
    if (merging.length === 0 && treeSha(record.dir, record.sha) === record.tree) return record.sha;
    const parents = [record.sha, ...merging].flatMap((parent) => ["-p", parent]);
    // A fixed identity, so a checkout with none configured still gets its commit.
    return gitOk(record.dir, [
        "-c",
        "user.name=toli check",
        "-c",
        "user.email=toli-check@localhost",
        "commit-tree",
        record.tree,
        ...parents,
        "-m",
        `toli check: the commit of the checked files, tree ${record.tree}`,
    ]);
}

/**
 * What a gate's recipe is told about its scope, so a recipe that checks only what changed can check what the commit
 * will change: TOLI_CHECK_BASE, the base it checks against (`record.base`: the merge base with the project's
 * integration branch, src/forge/check-base.ts; `git diff --name-only $TOLI_CHECK_BASE` lists the changed paths, a
 * merge's included), and TOLI_CHECK_COMMIT, the commit the checked files make. A check on the checkout's files
 * (`files`) with no base known is told the commit those files land on (HEAD when it started), during a `git merge`
 * also TOLI_CHECK_MERGE, the commits it merges (MERGE_HEAD, space-separated), and its TOLI_CHECK_COMMIT is
 * candidateCommit, for a recipe that judges committed content rather than the working tree. A gate on exactly HEAD is
 * told no merge and, with no base known, no base: both are emptied, so values a caller inherited never reach it; its
 * TOLI_CHECK_COMMIT is HEAD.
 */
function checkScope(record: GateRecord): Record<string, string> {
    if (record.files !== true)
        return { TOLI_CHECK_BASE: record.base ?? "", TOLI_CHECK_MERGE: "", TOLI_CHECK_COMMIT: record.sha };
    return {
        TOLI_CHECK_BASE: record.base ?? record.sha,
        TOLI_CHECK_MERGE: record.merging?.join(" ") ?? "",
        TOLI_CHECK_COMMIT: candidateCommit(record),
    };
}

/** runGateProcess's run of `record`'s recipe, from the gate record `file`. */
async function runRecipe(file: string, record: GateRecord): Promise<void> {
    // A closed terminal or dropped ssh session never stops a gate by itself; silence or SIGTERM/SIGINT does.
    process.on("SIGHUP", () => {});
    const callersGone = new AbortController();
    let recipeStarted = false;
    const endWatch = watchCallers(file, (reason) => {
        const what = `${record.recipe} at ${short(record.sha)}: ${reason}`;
        if (recipeStarted) {
            logDecision(
                record,
                "unattended",
                `${what}; its recipe runs on to its end and \`gate check\` reads the result`,
            );
            return;
        }
        logDecision(record, "callers-gone", `${what}; it left the line for a heavy-build slot`);
        callersGone.abort(`${reason}; it left the line for a heavy-build slot`);
    });
    try {
        // The recipe may run the project's browser tests against its local stack: keep that stack running (T1492).
        await withCheckSlot(
            record.dir,
            record.project,
            record.stallMinutes,
            async ({ env: slotEnv, scope }) => {
                if (callersGone.signal.aborted) return recordNeverRan(file, String(callersGone.signal.reason));
                recipeStarted = true;
                // The runaway limit (src/forge/gate-supervise.ts) follows the recipe's passes up to the moment it starts.
                const estimateMs = recipeEstimateMs(record.project, record.recipe);
                const supervised = updateRecord(file, (entry) => {
                    if (estimateMs === undefined) delete entry.estimateMs;
                    else entry.estimateMs = estimateMs;
                });
                const recipe: Argv = ["sh", "-c", record.recipe];
                const env = { ...process.env, ...slotEnv, ...checkScope(record) };
                const launch = launchInScope(scope, recipe);
                let run = await superviseRecipe(file, supervised, launch.argv, { ...env, ...launch.env });
                launch.stopSccache();
                if (launch.scopeFailed() && run.stopped === null) {
                    appendFileSync(record.log, `${scopeFailedWarning(run.end.code ?? 1)}\n`);
                    run = await superviseRecipe(file, supervised, recipe, env);
                }
                const final = updateRecord(file, (entry) => recordOutcome(entry, run));
                logDecision(final, final.status, outcomeText(final));
            },
            () => !callersGone.signal.aborted,
            () => callerSlot(file),
        );
    } catch (error) {
        // Waiting in line for the slot ends once nothing waits on the gate: that wait's refusal is this stop.
        if (!callersGone.signal.aborted) throw error;
        recordNeverRan(file, String(callersGone.signal.reason));
    } finally {
        endWatch();
    }
}
