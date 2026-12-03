// T828: a peer read "0 jawans" and "runs 0 of 2" from a machine whose native subagents (a lead's omp `task`
// subagents recorded with `task start --agent`) held every jawan slot. What a peer reads, `resources --json`, counts
// them in its runs and availability, and a peer's parse of it keeps the native count `fleet queues` shows.
import { describe, expect, test } from "bun:test";
import { parseResources } from "../src/fleet/fleet-probe.ts";
import { availabilityLine } from "../src/fleet/pick.ts";
import { ENV, fleet, ROOMY, remoteSnapshot } from "./fleet-fixture.ts";
import { withProject } from "./helpers.ts";

const EMPTY = { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0 };

describe("native subagent jawans in what a peer reads", () => {
    test("resources --json counts them in its availability, and a peer's parse keeps their count", () => {
        const box = fleet(remoteSnapshot("m2", { queue: EMPTY }), { ...ROOMY, maxRuns: 2 });
        withProject(box, "x");
        box.ok(["task", "add", "x", "task 1"]);
        box.ok(["task", "add", "x", "task 2"]);
        box.ok(["task", "start", "T1", "--agent", "T11Sub"]);
        box.ok(["task", "start", "T2", "--agent", "T12Sub"]);
        const payload = box.ok(["resources", "--json"], { env: ENV });
        const raw = JSON.parse(payload) as { activeRuns: number; available: boolean; reasons: string[] };
        // activeRuns counts run records only; the subagents hold the slots through queue.subagents.
        expect(raw.activeRuns).toBe(0);
        expect(raw.available).toBe(false);
        expect(raw.reasons).toContain("2 of 2 runs active (2 native subagents)");
        const seen = parseResources(payload);
        expect(seen.queue).toMatchObject({ jawansRunning: 2, subagents: 2 });
        const line = availabilityLine({
            machine: "m1",
            local: false,
            reachable: true,
            available: seen.available,
            reasons: seen.reasons,
            resources: seen,
        });
        expect(line).toContain("jawans at cap 2/2 (2 native subagents): queue instead");
    });

    test("fleet queues shows another machine's native subagent jawans as it published them", () => {
        const queue = { ...EMPTY, active: 2, jawansRunning: 2, subagents: 2, depth: 2 };
        const box = fleet(remoteSnapshot("m2", { activeRuns: 2, queue }), ROOMY);
        expect(box.ok(["fleet", "queues"], { env: ENV })).toContain(
            "m2: queue 2 (0 queued, 2 running + 0 waiting; 2 active, 0 held), 1 per jawan slot, jawans at cap 2/2 (2 native subagents): queue instead",
        );
    });
});
