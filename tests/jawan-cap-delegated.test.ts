import { describe, expect, test } from "bun:test";
import { agentReport, ENV, editBacklog, queueAt, reportingSession, twoSlots } from "./fleet-fixture.ts";
import type { Sandbox } from "./helpers.ts";

describe("a native subagent whose task it handed to another machine counts while its harness reports it running (T5219)", () => {
    // A subagent delegating its verify to another machine (`delegate`) while it kept working dropped out of the jawan
    // count, so the fleet's idle and escalation checks read its machine as idle while the subagent still ran there.
    const START = "2026-03-04T08:00:00.000Z";
    const LAPSED = "2026-03-04T08:40:00.000Z";
    const NOW = "2026-03-04T09:00:00.000Z";

    /** T1 dispatched to T11Sub from live lead session `pid` at START, with its verify open on m2 as m2/T9. */
    function delegatedDispatch(box: Sandbox, pid: number): void {
        reportingSession(box, pid);
        box.ok(["task", "start", "T1", "--agent", "T11Sub"], { now: START });
        editBacklog(box, (tasks) => {
            for (const task of tasks)
                if (task.id === "T1") {
                    task.agentSession = { agent: "T11Sub", pid };
                    task.delegatedTo = ["m2/T9"];
                    task.delegates = { "m2/T9": { status: "active", updatedAt: "2026-03-04T08:50:00.000Z" } };
                }
        });
    }

    test("a delegated task whose subagent still reports running is a running jawan", async () => {
        const box = twoSlots(1);
        const session = Bun.spawn(["sleep", "60"]);
        try {
            delegatedDispatch(box, session.pid);
            agentReport(box, "T11Sub", { pid: session.pid, at: "2026-03-04T08:59:19.000Z" });
            expect(queueAt(box, NOW)).toMatchObject({ jawansRunning: 1, subagents: 1 });
            expect(box.ok(["resources"], { env: ENV, now: NOW })).toContain("jawans 1/2 (1 native subagent)");
        } finally {
            session.kill();
            await session.exited;
        }
    });

    test("a delegated task whose subagent reported its end, or stopped reporting, takes no jawan slot here", async () => {
        const box = twoSlots(1);
        const session = Bun.spawn(["sleep", "60"]);
        try {
            delegatedDispatch(box, session.pid);
            agentReport(box, "T11Sub", { pid: session.pid, at: LAPSED, endedAt: LAPSED });
            expect(queueAt(box, NOW)).toMatchObject({ jawansRunning: 0, subagents: 0 });
            // No end, but its last beat is 20 minutes old: m2 holds the work, nothing shows the subagent running here.
            agentReport(box, "T11Sub", { pid: session.pid, at: LAPSED });
            expect(queueAt(box, NOW)).toMatchObject({ jawansRunning: 0, subagents: 0 });
        } finally {
            session.kill();
            await session.exited;
        }
    });
});
