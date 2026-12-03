// T4964: the builder's subagent ended while the task's verify was delegated to another machine. The tick never
// re-dispatches a task with a delegation still out, nor a T<n>-verify brief to the builder: it would verify its own work.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editBacklog } from "./fleet-fixture.ts";
import type { Sandbox } from "./helpers.ts";
import { BLOCKER, BRIEF, machine, runs, START, task } from "./redispatch-fixture.ts";

/** T1 worked by subagent Builder of a dead lead session, ended at 08:10, with slice m2/T9 in `state`. */
async function delegated(box: Sandbox, brief: string, state: Record<string, unknown> | null): Promise<void> {
    box.ok(["task", "add", "alpha", "ship the report page"]);
    const briefs = join(box.root, "data", "projects", "alpha", "briefs");
    mkdirSync(briefs, { recursive: true });
    writeFileSync(join(briefs, brief), BRIEF);
    const agents = join(box.root, "state", "agents");
    mkdirSync(agents, { recursive: true });
    const session = Bun.spawn(["true"]);
    await session.exited;
    box.ok(["task", "start", "T1", "--agent", "Builder"], { now: START });
    writeFileSync(
        join(agents, "Builder.json"),
        JSON.stringify({ pid: session.pid, at: "2026-03-04T08:10:00.000Z", endedAt: "2026-03-04T08:10:00.000Z" }),
    );
    editBacklog(box, (tasks) => {
        const t1 = tasks.find((entry) => entry.id === "T1");
        if (t1 === undefined) return;
        t1.agentSession = { agent: "Builder", pid: session.pid };
        t1.slices = ["m2/T9"];
        if (state === null) delete t1.delegates;
        else t1.delegates = { "m2/T9": state };
        delete t1.waitingOn;
    });
}

describe("the tick and a task with an outgoing delegation", () => {
    test("is never re-dispatched while the delegation is out, recorded or not", async () => {
        for (const state of [{ status: "active", updatedAt: "2026-03-04T08:05:00.000Z", notes: 0 }, null]) {
            const box = machine();
            await delegated(box, "T1.md", state);
            box.ok(["job", "tick"], { now: "2026-03-04T12:00:00.000Z" });
            expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
            expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Builder" });
        }
    });

    test("whose delegation came back never gets its T<n>-verify brief re-dispatched to the builder", async () => {
        const box = machine();
        await delegated(box, "T1-verify.md", { status: "done", updatedAt: "2026-03-04T08:30:00.000Z", notes: 1 });
        box.ok(["job", "tick"], { now: "2026-03-04T12:00:00.000Z" });
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Builder" });
    });
});
