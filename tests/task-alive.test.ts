// T4282: a loop that holds work for a task's jawan (a release train's clone and phase) asks `task alive` before it
// keeps holding it, so it never logs "busy" against an owner that died.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editBacklog } from "./fleet-fixture.ts";
import { sandbox, withProject } from "./helpers.ts";

const START = "2026-03-04T08:00:00.000Z";

describe("task alive", () => {
    test("live while its subagent runs; not once it ended, with the reason, in text and JSON", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        withProject(box, "alpha");
        box.ok(["task", "add", "alpha", "release rail"]);
        box.ok(["task", "start", "T1", "--agent", "Rail1"], { now: START });
        editBacklog(box, (tasks) => {
            const t1 = tasks.find((entry) => entry.id === "T1");
            if (t1 !== undefined) t1.agentSession = { agent: "Rail1", pid: process.pid };
        });
        const live = box.toli(["task", "alive", "T1"], { now: "2026-03-04T08:05:00.000Z" });
        expect(live).toMatchObject({ code: 0, stdout: "T1: live: agent Rail1 runs\n" });

        const agents = join(box.root, "state", "agents");
        mkdirSync(agents, { recursive: true });
        const end = "2026-03-04T08:10:00.000Z";
        writeFileSync(join(agents, "Rail1.json"), JSON.stringify({ pid: process.pid, at: end, endedAt: end }));
        const dead = box.toli(["task", "alive", "T1", "--json"], { now: "2026-03-04T08:11:00.000Z" });
        expect(dead.code).toBe(1);
        expect(JSON.parse(dead.stdout)).toEqual({ id: "T1", live: false, why: `agent Rail1 ended at ${end}` });

        box.ok(["task", "add", "alpha", "queued work"]);
        expect(box.toli(["task", "alive", "T2"])).toMatchObject({
            code: 1,
            stdout: "T2: no live jawan: T2 is queued\n",
        });
    });
});
