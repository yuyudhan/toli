// How the live extension hands a `[toli wake]` message to the lead's omp session.
//
// An idle session gets it as a new turn. A busy one must get it as an aside, never as a follow-up: omp holds a
// follow-up until the whole agent run ends, and a lead blocked in `wait` on its own jobs or subagents (or in a bash
// readiness wait) keeps that run going for minutes, so a `bin/toli talk` message or a finished jawan sat unread in the
// queue. An aside interrupts only interruptible waits (omp's `wait`, a backgroundable bash wait) and injects at the
// next step boundary; foreground tools keep running. A steer would also do it, but it cuts the rest of the tool batch
// and backgrounds running commands, which a wake has no reason to do.

/** The `sendUserMessage` options for a wake: a new turn when idle, an aside that wakes a waiting run when busy. */
export type WakeDelivery = { attribution: "agent" } | { deliverAs: "aside"; attribution: "agent" };

export function wakeDelivery(idle: boolean): WakeDelivery {
    return idle ? { attribution: "agent" } : { deliverAs: "aside", attribution: "agent" };
}
