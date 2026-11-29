// A heavy-build slot's job pool (docs/fleet.md "Heavy-build slots"): whoever takes a slot (src/fleet/build-queue.ts)
// sizes it at the slot's share of compile jobs and frees the jobs nobody holds, and toli's rustc wrapper
// (bin/shims/toli-rustc-wrapper) holds every crate compilation in the slot to one of its jobs.
import { readdirSync, readFileSync, rmSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { pidAlive, writeTextAtomic } from "../core/util.ts";

/**
 * Slot `slot`'s job pool (counting from 1): its `size` file holds the slot's share of compile jobs, and each job taken
 * is a file `<k>` (1..size) holding the pid of the rustc wrapper that took it. The wrapper of every crate compilation in
 * the slot (its own cargo's, a nested cargo's, one started through `$CARGO` or an absolute cargo path) takes a job
 * before it compiles and frees it after, so all of them together compile at most `size` crates at once.
 */
export const jobPoolDir = (slot: number): string => join(paths.buildSlotsDir(), `jobs-${slot}`);

/**
 * Size slot `slot`'s job pool at `jobs` and free the jobs nobody holds (`reclaimJobs`); best effort, since a full disk
 * never stops a build.
 */
export function shareJobs(slot: number, jobs: number): void {
    try {
        writeTextAtomic(join(jobPoolDir(slot), "size"), `${jobs}\n`);
    } catch {
        // A full disk: the wrapper finds no pool size and compiles at once, each cargo at its CARGO_BUILD_JOBS.
    }
    reclaimJobs(slot);
}

/**
 * How long a job file may name no pid before it counts as nobody's: a wrapper writes its pid right after it creates
 * the file, so one still empty this long after its last write had its writer killed between the two (T4021).
 */
export const UNOWNED_JOB_GRACE_MS = 5_000;

/**
 * Remove every job of slot `slot`'s pool that nobody holds: one naming a pid no longer alive, and one naming no pid
 * (empty or unparsable) last written over `UNOWNED_JOB_GRACE_MS` ago. The rustc wrapper takes such jobs over too, but
 * only while it waits for one, so a slot's pool starts whole for its new holder instead of a job short for each
 * wrapper killed between its create and its pid write (T4021).
 */
function reclaimJobs(slot: number): void {
    const dir = jobPoolDir(slot);
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch {
        return; // No pool yet.
    }
    const now = Date.now();
    for (const name of names) {
        if (!/^\d+$/.test(name) || !nobodysJob(join(dir, name), now)) continue;
        try {
            rmSync(join(dir, name));
        } catch {
            // Gone already (its wrapper ended or took it over), or a read-only disk: the wrapper's own takeover remains.
        }
    }
}

/**
 * Whether job file `file` is nobody's (`reclaimJobs`); false when it cannot be read, or when it changed while read (a
 * wrapper took the job over and created it afresh between the stat and the read, so its emptiness is its writer's).
 */
function nobodysJob(file: string, now: number): boolean {
    let owner: string;
    let before: Stats;
    let after: Stats;
    try {
        before = statSync(file);
        owner = readFileSync(file, "utf8").split("\n")[0] ?? "";
        after = statSync(file);
    } catch {
        return false;
    }
    if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) return false;
    if (/^[1-9]\d*$/.test(owner)) return !pidAlive(Number(owner));
    return now - after.mtimeMs > UNOWNED_JOB_GRACE_MS;
}
