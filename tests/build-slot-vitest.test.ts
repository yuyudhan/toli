// A build slot sizes Vitest's workers at half its share of the cores, at least one (T281: on a 12-core Linux worker a
// slot's share of 6 went to VITEST_MAX_WORKERS / VITEST_MAX_FORKS too; Vitest 4 lets those override a project's
// maxWorkers, and 6 jsdom forks at about two cores each took most of the box, so a portal's tests timed out in slots).
import { describe, expect, test } from "bun:test";
import { slotShareEnv } from "../src/jawans/env.ts";

/** The Vitest worker variables of a slot's share over `base` at `cargoJobs`. */
function vitestWorkers(base: Record<string, string | undefined>, cargoJobs: number): (string | undefined)[] {
    const share = slotShareEnv(base, cargoJobs);
    return [share.VITEST_MAX_WORKERS, share.VITEST_MAX_THREADS, share.VITEST_MAX_FORKS];
}

describe("a build slot's Vitest workers (T281)", () => {
    test("are half the slot's share, at least one", () => {
        expect(vitestWorkers({}, 12)).toEqual(["6", "6", "6"]);
        expect(vitestWorkers({}, 6)).toEqual(["3", "3", "3"]);
        expect(vitestWorkers({}, 3)).toEqual(["1", "1", "1"]);
        expect(vitestWorkers({}, 1)).toEqual(["1", "1", "1"]);
    });

    test("follow a lower build-jobs value set outside, and leave the Rust test threads at the full share", () => {
        expect(vitestWorkers({ CARGO_BUILD_JOBS: "2" }, 8)).toEqual(["1", "1", "1"]);
        expect(slotShareEnv({}, 6)).toMatchObject({ RUST_TEST_THREADS: "6", NEXTEST_TEST_THREADS: "6" });
    });

    test("leave a count the caller set out of the share, so the caller's stands", () => {
        const share = slotShareEnv({ VITEST_MAX_WORKERS: "50%", VITEST_MAX_FORKS: "8" }, 6);
        expect(share).not.toHaveProperty("VITEST_MAX_WORKERS");
        expect(share).not.toHaveProperty("VITEST_MAX_FORKS");
        expect(share.VITEST_MAX_THREADS).toBe("3");
    });
});
