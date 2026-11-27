// The heavy-build slots' line (src/fleet/build-line.ts), in process: a waiter's place is the number it arrived with,
// so one that joins the line late is still ahead of every later arrival, whatever order the tickets are taken in
// (T2276), and one that gives way to a release-priority run is passed only while that run lasts (T2321).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
    firstInLine,
    giveWayInLine,
    leaveLine,
    placeInLine,
    slotWaiters,
    takeTicket,
} from "../src/fleet/build-line.ts";
import { type Flock, flock } from "../src/fleet/cargo-lock.ts";
import { tempDir } from "./helpers.ts";

let previousRoot: string | undefined;

beforeEach(() => {
    previousRoot = process.env.TOLI_ROOT;
    process.env.TOLI_ROOT = tempDir("build-line");
});

afterEach(() => {
    if (previousRoot === undefined) delete process.env.TOLI_ROOT;
    else process.env.TOLI_ROOT = previousRoot;
});

function lock(): Flock {
    const found = flock();
    if (found === null) throw new Error("flock(2) unavailable");
    return found;
}

describe("build line places", () => {
    test("an earlier arrival that joins the line later is still first", () => {
        const flocked = lock();
        const early = placeInLine(flocked);
        const late = placeInLine(flocked);
        expect(late).toBeGreaterThan(early);
        const lateTicket = takeTicket(flocked, late);
        const earlyTicket = takeTicket(flocked, early);
        try {
            expect(earlyTicket.seq).toBe(early);
            expect(firstInLine(earlyTicket, flocked, () => false)).toBe(true);
            expect(firstInLine(lateTicket, flocked, () => false)).toBe(false);
        } finally {
            leaveLine(earlyTicket, flocked);
            leaveLine(lateTicket, flocked);
        }
    });

    test("a waiter giving way is passed while its release run lasts, and first again once it ends", () => {
        const flocked = lock();
        const yielding = takeTicket(flocked, placeInLine(flocked));
        const later = takeTicket(flocked, placeInLine(flocked));
        let releaseRuns = true;
        const running = (run: string): boolean => run === "r-rel" && releaseRuns;
        try {
            giveWayInLine(yielding, flocked, "r-rel");
            expect(firstInLine(later, flocked, running)).toBe(true);
            releaseRuns = false;
            expect(firstInLine(later, flocked, running)).toBe(false);
            releaseRuns = true;
            giveWayInLine(yielding, flocked, null);
            expect(firstInLine(later, flocked, running)).toBe(false);
            expect(firstInLine(yielding, flocked, running)).toBe(true);
        } finally {
            leaveLine(yielding, flocked);
            leaveLine(later, flocked);
        }
    });

    test("a waiter giving way to a running release run is no build waiting for a slot", () => {
        const flocked = lock();
        const yielding = takeTicket(flocked, placeInLine(flocked));
        try {
            giveWayInLine(yielding, flocked, "r-rel");
            expect(slotWaiters(flocked, () => true)).toBe(false);
            expect(slotWaiters(flocked, () => false)).toBe(true);
        } finally {
            leaveLine(yielding, flocked);
        }
    });
});
