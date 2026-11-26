// T3133: a rail jawan's checkout held its 200 GB target, so the keeper skipped it and freed nothing while free disk
// ran to 0. Between its builds, a held checkout's target is now trimmed: its stale artifacts and every incremental
// entry go, never the whole target, and nothing goes while a build is live in it.
import { describe, expect } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import {
    agedTarget,
    artifact,
    buildOutput,
    dfLine,
    holdLock,
    keeperBox,
    keeperTest,
    runningJawan,
} from "./disk-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const JAWAN = "jawan j-20261105-000000-test works in it";
const TRIM_STEP = "step 1: trim of a held checkout's target between its builds";

/**
 * Machine m1 with project alpha, whose clone a running jawan works in; its target holds artifacts unused for 10 h,
 * fresh ones and a fresh incremental session. On a 200 GB disk (emergency level 6 GB), 30 GB are free while that
 * session is there and 100 GB once it is gone, so the keeper (floor 50) must take it to get back to the floor.
 */
function heldClone(box: Sandbox): { target: string; stale: string[]; fresh: string[]; session: string } {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = realpathSync(withProject(box, "alpha"));
    buildOutput(box, clone);
    const target = join(clone, "target");
    const { stale, fresh } = agedTarget(target, 600);
    const session = join(target, "debug", "incremental", "alpha-9z8y", "s-new-working");
    artifact(join(session, "dep-graph.bin"));
    runningJawan(box, "alpha", clone);
    box.stub("docker", "exit 1");
    box.stub("sccache", "exit 2");
    box.stub("df", `if [ -e "${session}" ]; then kb=$((30 * 1048576)); else kb=$((100 * 1048576)); fi\n${dfLine(200)}`);
    return { target, stale, fresh, session };
}

const keep = (box: Sandbox): KeepReport =>
    JSON.parse(box.ok(["disk", "keep", "--floor", "50", "--json"], { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;

describe("a held checkout's target between its builds", () => {
    keeperTest("loses its stale artifacts and incremental output, never the whole target", () => {
        const box = keeperBox();
        const { target, stale, fresh, session } = heldClone(box);
        const report = keep(box);
        const lines = report.lines.join("\n");
        expect(lines).toContain(`skipped ${target}: ${JAWAN}`);
        const swept = `swept 5 stale or incremental artifacts from ${target} (unused for 180 min, or incremental, `;
        const trim = report.lines.find((line) => line.startsWith(swept));
        expect(trim).toEndWith(`(${TRIM_STEP})`);
        expect(lines).not.toContain(`deleted ${target}`);
        for (const path of stale) expect(existsSync(path)).toBe(false);
        expect(existsSync(session)).toBe(false);
        for (const path of fresh) expect(existsSync(path)).toBe(true);
        expect(existsSync(join(target, "debug", "deps", "libx.rlib"))).toBe(true);
        expect(existsSync(join(target, "debug", ".cargo-lock"))).toBe(true);
        expect(report.freeAfterGB).toBe(100);
    });

    keeperTest("stays whole while a build holds cargo's lock in it, and the keeper says why", () => {
        const box = keeperBox();
        const { target, stale, session } = heldClone(box);
        const lock = join(target, "debug", ".cargo-lock");
        const release = holdLock(lock);
        try {
            const lines = keep(box).lines.join("\n");
            expect(lines).toContain(`kept ${target}: in use (a build holds ${lock}) (${TRIM_STEP})`);
            for (const path of stale) expect(existsSync(path)).toBe(true);
            expect(existsSync(session)).toBe(true);
        } finally {
            release();
        }
    });
});
