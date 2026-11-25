// Where delegated work lives, and who may place it (docs/sardars.md "One owner per task"): a delegated task has one
// live copy across the fleet, so one machine places it at a time. `delegate --for` (src/fleet/delegate.ts) asks
// placementRefusal before sending anything.
import type { Task } from "./backlog.ts";

/**
 * The fleet ids `task` was delegated as that still carry its work (not dropped, not handed back). On a delegated
 * task these are where it was forwarded: its own drop then means "forwarded", not "given up".
 */
export function liveDelegations(task: Task): string[] {
    return (task.delegatedTo ?? []).filter((id) => {
        const state = task.delegates?.[id];
        return state === undefined || (state.status !== "dropped" && state.handedBack === undefined);
    });
}

/**
 * Why `delegate --for` must not place `task`'s work again, or null when it may. Work another machine delegated here
 * that this machine dropped or handed back is that delegator's to place now: forwarding it from here would reopen it
 * next to the delegator's own re-placement. And while a copy forwarded on is open (a delegation that forwarded the
 * work, or one the work was forwarded to: `forwardedBy`), the machine that forwarded it places the work: another
 * delegation from here would be a second live copy.
 */
export function placementRefusal(task: Task): string | null {
    const by = task.delegatedBy;
    if (by !== undefined && task.status === "dropped") {
        const closed = task.handedBack === undefined ? "is dropped" : "was handed back";
        return `${task.id} ${closed}: ${by.machine} delegated it and places the work now (one owner per task); never forward it from here`;
    }
    const forwarded = liveDelegations(task).filter(
        (fid) =>
            task.delegates?.[fid]?.status !== "done" &&
            (task.forwardedBy?.[fid] !== undefined || task.delegates?.[fid]?.forwarded === true),
    );
    if (forwarded.length === 0) return null;
    const copies = forwarded.map((fid) => {
        const via = task.forwardedBy?.[fid];
        return via === undefined ? `${fid} (it forwarded the work on)` : `${fid} (forwarded by ${via})`;
    });
    return `${task.id} is already placed: the work lives at ${copies.join(", ")} (one owner per task); wait for its report, or have it handed back (task handback) before placing it again`;
}
