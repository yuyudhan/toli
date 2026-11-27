// T3743: boxes running 5-9 in-session subagents were told they were idle; helpers on no task counted nowhere. The
// queue's agentsLive (src/fleet/queue.ts) counts every live agent; `fleet check` reads it (tests/fleet-check.test.ts).
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV } from "./fleet-fixture.ts";
import { queued, T0, withTasks } from "./queues-fixture.ts";

describe("agentsLive", () => {
    test("counts every fresh agent report with no end, tied to a task or not; jawansRunning keeps slots", () => {
        const box = withTasks(queued(0), 5);
        const report = (id: string, value: { at: string; endedAt?: string }): void => {
            const dir = join(box.root, "state", "agents");
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${id}.json`), JSON.stringify({ pid: process.pid, ...value }));
        };
        const queueNow = (): Record<string, unknown> => {
            const resources: { queue: Record<string, unknown> } = JSON.parse(
                box.ok(["resources", "--json"], { env: ENV, now: T0 }),
            );
            return resources.queue;
        };
        for (let n = 1; n <= 5; n++) {
            box.ok(["task", "start", `T${n}`, "--agent", `A${n}Sub`], { now: T0 });
            report(`A${n}Sub`, { at: T0 });
        }
        expect(queueNow()).toMatchObject({ jawansRunning: 5, subagents: 5, agentsLive: 5 });
        // A lead's scout and verifier, recorded on no task: no jawan slot, but the machine is working.
        report("ScoutSub", { at: T0 });
        report("VerifySub", { at: T0 });
        expect(queueNow()).toMatchObject({ jawansRunning: 5, agentsLive: 7 });
        // Ended, or silent past the beat timeout: not live.
        report("DoneSub", { at: T0, endedAt: T0 });
        report("LapsedSub", { at: "2026-11-10T08:00:00.000Z" });
        expect(queueNow()).toMatchObject({ jawansRunning: 5, agentsLive: 7 });
    });
});
