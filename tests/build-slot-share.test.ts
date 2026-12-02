// An inherited slot share toli set itself is recomputed, never kept as an outer cap (T4413: a lead session snapshots
// its share at start and its native subagents inherit it, so after capacity.cargoJobs was raised from 1 to 3 every
// build still ran at one cargo job and one Vitest worker). A value set outside toli still caps.
import { describe, expect, test } from "bun:test";
import { jawanEnv, slotShareEnv } from "../src/jawans/env.ts";

describe("an inherited slot share (T4413)", () => {
    test("toli's own values are recomputed from the current cargo jobs", () => {
        const lead = slotShareEnv({}, 1);
        expect(slotShareEnv({ ...lead }, 3)).toMatchObject({
            CARGO_BUILD_JOBS: "3",
            RUST_TEST_THREADS: "3",
            NEXTEST_TEST_THREADS: "3",
            VITEST_MAX_WORKERS: "1",
        });
        expect(slotShareEnv({ ...lead }, 6)).toMatchObject({
            VITEST_MAX_WORKERS: "3",
            VITEST_MAX_THREADS: "3",
            VITEST_MAX_FORKS: "3",
        });
        expect(jawanEnv({ ...lead }, "r1", 3).CARGO_BUILD_JOBS).toBe("3");
        // Inherited again, through a jawan and then a build slot.
        expect(slotShareEnv(jawanEnv({ ...lead }, "r1", 2), 4).CARGO_BUILD_JOBS).toBe("4");
    });

    test("a build-jobs cap the user set still caps after the cargo jobs are raised", () => {
        // Set before the lead's share: at most the old share, and between the old and the raised one.
        expect(slotShareEnv({ CARGO_BUILD_JOBS: "1" }, 3).CARGO_BUILD_JOBS).toBe("1");
        expect(slotShareEnv(slotShareEnv({ CARGO_BUILD_JOBS: "1" }, 3), 8).CARGO_BUILD_JOBS).toBe("1");
        expect(slotShareEnv(slotShareEnv({ CARGO_BUILD_JOBS: "2" }, 1), 3).CARGO_BUILD_JOBS).toBe("2");
        // Set over the inherited share.
        const share = slotShareEnv({ ...slotShareEnv({}, 1), CARGO_BUILD_JOBS: "2" }, 3);
        expect(share.CARGO_BUILD_JOBS).toBe("2");
        expect(share.NEXTEST_TEST_THREADS).toBe("2");
    });

    test("a test-thread or Vitest worker count the user set stands", () => {
        const share = slotShareEnv({ ...slotShareEnv({}, 1), RUST_TEST_THREADS: "1", VITEST_MAX_WORKERS: "2" }, 6);
        expect(share).not.toHaveProperty("RUST_TEST_THREADS");
        expect(share).not.toHaveProperty("VITEST_MAX_WORKERS");
        expect(share).toMatchObject({ NEXTEST_TEST_THREADS: "6", VITEST_MAX_FORKS: "3" });
        // Set before the lead's share: a lead's environment is its own with the share over it.
        const user = { NEXTEST_TEST_THREADS: "1", VITEST_MAX_FORKS: "4" };
        const again = slotShareEnv({ ...user, ...slotShareEnv(user, 1) }, 3);
        expect(again).not.toHaveProperty("NEXTEST_TEST_THREADS");
        expect(again).not.toHaveProperty("VITEST_MAX_FORKS");
    });
});
