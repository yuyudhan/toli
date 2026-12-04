// T1243: an omp subagent whose omp still runs is parked there (waiting on a verify, say), not dead: that session can
// revive it, so the tick posts it to the lead and never re-dispatches it.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editBacklog } from "./fleet-fixture.ts";
import { BLOCKER, BRIEF, inbox, machine, runs, START, task } from "./redispatch-fixture.ts";

describe("a subagent parked in its live lead session", () => {
    test("is posted to the lead as a nudge, never re-dispatched", () => {
        const box = machine();
        box.ok(["task", "add", "alpha", "release rail: merge, gate, tag"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        box.ok(["task", "start", "T1", "--agent", "Rail1"], { now: START });
        editBacklog(box, (tasks) => {
            const t1 = tasks.find((entry) => entry.id === "T1");
            if (t1 !== undefined) t1.agentSession = { agent: "Rail1", pid: process.pid };
        });
        // The omp that ran it (this live process) saw it stop running: it is parked there, waiting on a verify, and
        // that session can still revive it.
        const agents = join(box.root, "state", "agents");
        mkdirSync(agents, { recursive: true });
        const end = "2026-03-04T08:10:00.000Z";
        writeFileSync(join(agents, "Rail1.json"), JSON.stringify({ pid: process.pid, at: end, endedAt: end }));
        box.ok(["job", "tick"], { now: "2026-03-04T08:26:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T10:00:00.000Z" });
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Rail1" });
        const nudge = inbox(box).find((item) => item.startsWith("# 1 active task has no live run"));
        expect(nudge).toContain(`its agent Rail1 is parked in its lead session (omp pid ${process.pid}) since`);
        expect(nudge).toContain(`revive Rail1 in its lead session (omp pid ${process.pid})`);
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).not.toContain("T1: re-dispatched");
    });
});
