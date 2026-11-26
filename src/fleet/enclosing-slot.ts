// Whether a build already runs inside a heavy-build slot (docs/fleet.md "Heavy-build slots"), so `bin/toli build-slot`,
// the cargo shim and the rustc wrapper's probe reuse that slot instead of queueing for a second one (T601).
import { ancestry, ancestryOf } from "../core/ancestry.ts";
import { busySlots, slotHeld } from "./build-queue.ts";
import { heldCargoSlot } from "./outside-builds.ts";

/** Names the pid of the process holding the slot `TOLI_BUILD_SLOT` names, as that holder recorded it in its lock file. */
const SLOT_HOLDER_ENV = "TOLI_BUILD_SLOT_HOLDER";

/**
 * The slot process `pid` (by default this one) already runs in (counting from 1), or null. `bin/toli build-slot`, so
 * the cargo shim, the rustc wrapper's probe (`build-slot --cargo`) and the detached holder it starts
 * (`build-slot --hold <pid>`, asking about its subject) all ask this before they queue, so
 * a build inside a slot never waits for the slot it runs in. It runs in one when
 * - this process's `TOLI_BUILD_SLOT` names a busy slot and its `TOLI_BUILD_SLOT_HOLDER` that slot's holder, which
 *   whoever takes a slot exports (`slotMarker`), so a builder a test kit detached from the slot's process tree still
 *   counts (a holder inherits the environment of the process that started it); or
 * - a busy slot's holder is `pid` or one of its ancestors, so a layer that dropped the variables (`env -u`, a
 *   script that rebuilds its environment) changes nothing: the pid in a busy slot's lock file, or a cargo whose
 *   rustc-wrapper holder holds a slot for it (`cargo-<pid>.held`, src/fleet/cargo-slot.ts).
 * A slot is busy only while its holder's flock is held, so a `TOLI_BUILD_SLOT` left by a holder that died, naming a
 * slot nobody holds now, never skips the line; nor does one naming a slot another build has taken since (T2276). A
 * held slot whose lock file has no record (a full disk kept its holder from writing one, T3257) still encloses a
 * process whose marker names it and whose ancestors include the holder the marker names: queueing would wait behind
 * the very slot an ancestor holds, forever on a one-slot machine.
 */
export function enclosingSlot(pid: number = process.pid): number | null {
    const busy = busySlots();
    const marked = busy.find(
        ({ slot, pid }) => process.env.TOLI_BUILD_SLOT === String(slot) && process.env[SLOT_HOLDER_ENV] === String(pid),
    );
    if (marked !== undefined) return marked.slot;
    const markedSlot = Number(process.env.TOLI_BUILD_SLOT ?? "");
    const markedHolder = Number(process.env[SLOT_HOLDER_ENV] ?? "");
    const unrecorded =
        Number.isInteger(markedSlot) &&
        markedSlot > 0 &&
        Number.isInteger(markedHolder) &&
        markedHolder > 0 &&
        !busy.some(({ slot }) => slot === markedSlot) &&
        slotHeld(markedSlot);
    if (busy.length === 0 && !unrecorded) return null; // A held cargo's holder holds a busy slot too.
    const above = ancestryOf(pid);
    if (unrecorded && above.includes(markedHolder)) return markedSlot;
    for (const ancestor of above) {
        const holder = busy.find((slot) => slot.pid === ancestor);
        if (holder !== undefined) return holder.slot;
        const cargo = heldCargoSlot(ancestor);
        if (cargo !== null) return cargo;
    }
    return null;
}

/**
 * The variables a command run in slot `slot` gets, naming the slot and its holder (`holder`, else the pid its lock file
 * records), so a builder it detaches from its process tree runs in that slot (`enclosingSlot`).
 */
export function slotMarker(slot: number, holder?: number): Record<string, string> {
    const pid = holder ?? busySlots().find((busy) => busy.slot === slot)?.pid;
    return { TOLI_BUILD_SLOT: String(slot), ...(pid === undefined ? {} : { [SLOT_HOLDER_ENV]: String(pid) }) };
}

/** A slot a process says it runs in: the slot's number (from 1) and the pid of the process holding it. */
export type SlotClaim = { slot: number; holder: number };

/**
 * The slot this process runs in, as a claim another process can check (`claimHolds`): the busy slot whose holder is
 * its nearest ancestor, else the slot its marker names (`slotMarker`); null outside every slot. A `gate run` records
 * it with itself as the gate's caller, so a gate still waiting in line runs in the slot of a caller that only waits on
 * it (src/forge/gate-runner.ts, T2948).
 */
export function slotClaim(): SlotClaim | null {
    const busy = busySlots();
    if (busy.length === 0) return null;
    for (const pid of ancestry()) {
        const held = busy.find((busySlot) => busySlot.pid === pid);
        if (held !== undefined) return { slot: held.slot, holder: held.pid };
    }
    const slot = Number(process.env.TOLI_BUILD_SLOT ?? "");
    const holder = Number(process.env[SLOT_HOLDER_ENV] ?? "");
    return Number.isInteger(slot) && slot > 0 && Number.isInteger(holder) && holder > 0 ? { slot, holder } : null;
}

/**
 * Whether `claim`, made by process `claimant`, holds now: its holder holds that very slot (a holder that died freed
 * it with its flock, and a slot taken since names another holder) and is `claimant` or one of its ancestors, so a
 * marker copied into an unrelated process's environment never counts.
 */
export function claimHolds(claim: SlotClaim, claimant: number): boolean {
    if (!busySlots().some(({ slot, pid }) => slot === claim.slot && pid === claim.holder)) return false;
    return ancestryOf(claimant).includes(claim.holder);
}
