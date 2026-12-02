// Delegations waiting in this machine's outbox, as `bin/toli delegate` (src/fleet/delegate.ts) sees them before it
// sends: the same work queued for the target goes as that copy, and for another machine it is not sent again (T4596).
import { ToliError, warn } from "../core/util.ts";
import { queuedItems, sendingItems } from "../jobs/outbox-queue.ts";
import { type Delegation, delegationKey, parseDelegation } from "./delegation-receive.ts";

/** A delegation waiting in this machine's outbox for machine `to`. */
export type QueuedDelegation = { delegation: Delegation; to: string; sending: boolean };

/**
 * Every delegation waiting in this machine's outbox: `sending` when a live process is sending it right now (a claim
 * whose process died is back in the queue first, src/jobs/outbox-queue.ts).
 */
function queuedDelegations(): QueuedDelegation[] {
    const copies = [
        ...sendingItems().map(({ item }) => ({ item, sending: true })),
        ...queuedItems().map(({ item }) => ({ item, sending: false })),
    ];
    const waiting: QueuedDelegation[] = [];
    for (const { item, sending } of copies) {
        const to = item.to?.name;
        if (item.kind !== "delegation" || to === undefined) continue;
        try {
            waiting.push({ delegation: parseDelegation(item.body), to, sending });
        } catch {
            // Not a delegation this toli reads: the tick sends it as it is, and it matches no work placed here.
        }
    }
    return waiting;
}

/**
 * The copy of `delegation`'s work (delegationKey) already waiting for `target`, or null. A lead that runs `delegate`
 * again (the target was unreachable, or a run was killed mid-send) sends that copy instead of queueing another. With
 * none for `target`, the same work waiting for another machine lands there by itself, so sending it to `target` too
 * would make a second task: refused unless `force`. Other work for the same `--for` task (a slice or split) goes with a
 * warning naming the copy that waits.
 */
export function queuedCopy(target: string, delegation: Delegation, force: boolean): QueuedDelegation | null {
    const key = delegationKey(delegation);
    const waiting = queuedDelegations();
    const earlier = waiting.find((copy) => copy.to === target && delegationKey(copy.delegation) === key);
    if (earlier !== undefined) return earlier;
    const forTask = delegation.fromTask;
    const elsewhere = waiting.filter((copy) => copy.to !== target);
    const same = elsewhere.find((copy) => delegationKey(copy.delegation) === key);
    if (same !== undefined && !force)
        throw new ToliError(
            `not sent: ${forTask === undefined ? "the same delegation" : `${forTask}'s delegation`} is already queued for ${same.to} (${same.delegation.id}), not delivered yet: its task id arrives here as a wake once it lands; wait for it, or --force sends it to ${target} as well`,
        );
    const sibling = forTask === undefined ? undefined : elsewhere.find((copy) => copy.delegation.fromTask === forTask);
    if (sibling !== undefined && sibling !== same)
        warn(
            `${forTask} also has a delegation queued for ${sibling.to} (${sibling.delegation.id}: ${sibling.delegation.title}), not delivered yet: this one goes to ${target} besides it`,
        );
    return null;
}
