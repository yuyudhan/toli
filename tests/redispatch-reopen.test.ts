// T1120: the tick never spawns a reopened task's brief (the round that closed; its follow-up is the lead's), nor a
// verify brief for the task it checks (it is for a machine that did not build the work, never the builder's clone).
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editBacklog } from "./fleet-fixture.ts";
import type { Sandbox } from "./helpers.ts";
import { BLOCKER, BRIEF, inbox, machine, type RunRecord, runs, START, task } from "./redispatch-fixture.ts";

const VERIFY_BRIEF = "TOLI_BRIEF v1\nWork: verify\n\n# T1 verify: check the report page (independent, non-builder)\n";

/** Machine m1 with T1 on alpha (`shape`), its brief written as `file`, and the agents' report directory. */
function briefedTask(file: string, text: string, shape: string[] = []): { box: Sandbox; agents: string } {
    const box = machine();
    box.ok(["task", "add", "alpha", "build the report page", ...shape]);
    const briefs = join(box.root, "data", "projects", "alpha", "briefs");
    mkdirSync(briefs, { recursive: true });
    writeFileSync(join(briefs, file), text);
    const agents = join(box.root, "state", "agents");
    mkdirSync(agents, { recursive: true });
    return { box, agents };
}

/** Native subagent `agent`'s report: it ended at `end`, seen by this (live) lead session. */
function ended(agents: string, agent: string, end: string): void {
    writeFileSync(join(agents, `${agent}.json`), JSON.stringify({ pid: process.pid, at: end, endedAt: end }));
}

/** T1's native subagent was recorded by a lead session that has exited since. */
async function leadSessionGone(box: Sandbox, agent: string): Promise<void> {
    const session = Bun.spawn(["true"]);
    await session.exited;
    editBacklog(box, (tasks) => {
        const t1 = tasks.find((entry) => entry.id === "T1");
        if (t1 !== undefined) t1.agentSession = { agent, pid: session.pid };
    });
}

/** The runs other than the slot-holding BLOCKER. */
const spawned = (box: Sandbox): RunRecord[] => runs(box).filter((run) => run.id !== BLOCKER);

describe("the tick never spawns a reopened task's brief, nor a verify brief for the task it checks", () => {
    test("a reopen naming a native subagent starts no run when that subagent ends its round or dies", async () => {
        const { box, agents } = briefedTask("T1.md", BRIEF);
        box.ok(["task", "start", "T1", "--agent", "Build1"], { now: START });
        ended(agents, "Build1", "2026-03-04T08:10:00.000Z");
        box.ok(["task", "done", "T1"], { now: "2026-03-04T08:15:00.000Z" });
        // The lead hands a fix round to a live subagent; it finishes the round and the lead reviews it.
        box.ok(["task", "start", "T1", "--reopen", "--agent", "Fix1"], { now: "2026-03-04T09:00:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T09:01:00.000Z" });
        ended(agents, "Fix1", "2026-03-04T09:05:00.000Z");
        box.ok(["job", "tick"], { now: "2026-03-04T09:30:00.000Z" });
        expect(spawned(box)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Fix1" });
        // Its lead session ends too: the follow-up is still the lead's, never a spawn of the finished round's brief.
        await leadSessionGone(box, "Fix1");
        box.ok(["job", "tick"], { now: "2026-03-04T10:00:00.000Z" });
        expect(spawned(box)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Fix1" });
        expect(inbox(box).some((item) => item.includes("active task has no live run"))).toBe(true);
    });

    test("a reopen without --agent starts no run from the earlier round's ended subagent", () => {
        const { box, agents } = briefedTask("T1.md", BRIEF);
        box.ok(["task", "start", "T1", "--agent", "Build1"], { now: START });
        ended(agents, "Build1", "2026-03-04T08:10:00.000Z");
        box.ok(["task", "done", "T1"], { now: "2026-03-04T08:15:00.000Z" });
        box.ok(["task", "start", "T1", "--reopen"], { now: "2026-03-04T09:00:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T09:01:00.000Z" });
        expect(spawned(box)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Build1" });
    });

    test("a reopen of a task that never had a jawan is posted to the lead as before, never spawned", () => {
        const { box } = briefedTask("T1.md", BRIEF);
        box.ok(["task", "start", "T1"], { now: START });
        box.ok(["task", "done", "T1"], { now: "2026-03-04T08:15:00.000Z" });
        box.ok(["task", "start", "T1", "--reopen"], { now: "2026-03-04T09:00:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T09:20:00.000Z" });
        expect(spawned(box)).toHaveLength(0);
        expect(task(box, "T1").status).toBe("active");
        expect(inbox(box).some((item) => item.startsWith("# 1 active task has no live run"))).toBe(true);
    });

    test("a dead builder subagent's task is not re-dispatched with its verify brief", async () => {
        const { box } = briefedTask("T1-verify.md", VERIFY_BRIEF);
        box.ok(["task", "start", "T1", "--agent", "Build1"], { now: START });
        await leadSessionGone(box, "Build1");
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        expect(spawned(box)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Build1" });
    });

    test("verify work's own dead subagent is still re-dispatched with its verify brief", async () => {
        const { box } = briefedTask("T1.md", VERIFY_BRIEF, ["--shape", "verify"]);
        box.ok(["task", "start", "T1", "--agent", "Check1"], { now: START });
        await leadSessionGone(box, "Check1");
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        const next = spawned(box)[0];
        expect(next).toMatchObject({ status: "queued" });
        expect(readFileSync(next?.briefPath ?? "", "utf8")).toStartWith(VERIFY_BRIEF.trimEnd());
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: next?.id });
    });
});
