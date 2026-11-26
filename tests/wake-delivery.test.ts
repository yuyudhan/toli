import { describe, expect, test } from "bun:test";
import { wakeDelivery } from "../src/harness/wake-delivery.ts";

type SendOptions = { deliverAs?: "followUp" | "steer" | "aside"; attribution?: "agent" | "user" };

/**
 * omp's queue semantics for `sendUserMessage`, as pi-agent-core's agent loop applies them: no `deliverAs` on an idle
 * session starts a turn; a follow-up is read only when the agent run stops (`getFollowUpMessages` at the yield
 * point); a steer or an aside aborts an interruptible `wait` and is read at the next step boundary.
 */
class LeadSession {
    readonly read: { message: string; atSecond: number }[] = [];
    #waitEndsAt: number | null = null;
    #queued: { message: string; interruptsWait: boolean }[] = [];

    /** The lead calls `wait` on its jobs or subagents; the run stays busy until the wait ends. */
    blockInWait(untilSecond: number): void {
        this.#waitEndsAt = untilSecond;
    }

    isIdle(): boolean {
        return this.#waitEndsAt === null;
    }

    sendUserMessage(message: string, options: SendOptions, atSecond: number): void {
        if (options.deliverAs === undefined) {
            if (!this.isIdle()) throw new Error("a turn cannot start while the run is busy");
            this.read.push({ message, atSecond });
            return;
        }
        const interruptsWait = options.deliverAs !== "followUp";
        this.#queued.push({ message, interruptsWait });
        if (interruptsWait) this.#endRun(atSecond);
    }

    /** Time passes with nothing else arriving: the wait runs out and the run stops. */
    advanceTo(second: number): void {
        if (this.#waitEndsAt !== null && second >= this.#waitEndsAt) this.#endRun(this.#waitEndsAt);
    }

    #endRun(atSecond: number): void {
        this.#waitEndsAt = null;
        for (const queued of this.#queued) this.read.push({ message: queued.message, atSecond });
        this.#queued = [];
    }
}

describe("wakeDelivery: a wake reaches the lead even while it waits on its own work", () => {
    test("a talk message wakes a lead blocked in wait the moment it is delivered", () => {
        const lead = new LeadSession();
        lead.blockInWait(240);
        lead.sendUserMessage("[toli wake] talk from mac-mini", wakeDelivery(lead.isIdle()), 10);
        lead.advanceTo(240);
        expect(lead.read).toEqual([{ message: "[toli wake] talk from mac-mini", atSecond: 10 }]);
    });

    test("an idle lead gets the wake as a new turn", () => {
        const lead = new LeadSession();
        lead.sendUserMessage("[toli wake] T12 done", wakeDelivery(lead.isIdle()), 5);
        expect(lead.read).toEqual([{ message: "[toli wake] T12 done", atSecond: 5 }]);
    });
});
