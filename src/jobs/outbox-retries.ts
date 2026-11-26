// Each target's failed delivery tries (docs/peers.md "The queue"): every HTTPS flush to a paired peer
// (src/peer/deliver.ts) and every ssh delivery the outbox makes (src/jobs/outbox.ts) records here whether it reached
// its target. A failure adds one try and keeps its error; a try that reaches the target removes its entry, so what
// `peer list` and `peer status` show is the run of failures since the target last answered.
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";

/** One target's failures in a row: how many, since when, and the last one's time and error. */
export type Retry = { failures: number; since: string; lastAt: string; lastError: string };

/** state/outbox-retries.json: per target machine name. */
export type Retries = Record<string, Retry>;

export function readRetries(): Retries {
    return readJson<Retries>(paths.outboxRetries(), {});
}

function updateRetries(change: (retries: Retries) => boolean): void {
    withLock(paths.lock("outbox-retries"), () => {
        const retries = readRetries();
        if (change(retries)) writeJsonAtomic(paths.outboxRetries(), retries);
    });
}

/** A delivery try to `target` failed with `error`. */
export function noteFailedTry(target: string, error: string): void {
    const at = now().toISOString();
    updateRetries((retries) => {
        const before = retries[target];
        retries[target] = {
            failures: (before?.failures ?? 0) + 1,
            since: before?.since ?? at,
            lastAt: at,
            lastError: error.split("\n")[0]?.trim() ?? "",
        };
        return true;
    });
}

/** A delivery try reached `target` (it took the items, or answered with receipts): its failures end. */
export function noteReached(target: string): void {
    updateRetries((retries) => {
        if (retries[target] === undefined) return false;
        delete retries[target];
        return true;
    });
}
