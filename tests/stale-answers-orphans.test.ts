// T5047 (Ayush #5): a stale task's "answer recorded since" lists only the answers it waits on, and a subagent killed
// with its lead session is listed for a re-dispatch that keeps its worktree, never restarted by the tick.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../src/records/backlog.ts";
import { type StaleTask, staleTasks } from "../src/records/stale.ts";
import { editBacklog } from "./fleet-fixture.ts";
import { inProcess, tempDir } from "./helpers.ts";
import { BLOCKER, BRIEF, machine, runs, START, task } from "./redispatch-fixture.ts";

const ENDED = "2026-03-04T08:20:00.000Z";

/** An alpha task as the backlog records it, with `fields` over it. */
function entry(id: string, fields: Partial<Task>): Task {
    return {
        id,
        project: "alpha",
        title: id,
        shape: "build",
        status: "queued",
        notes: [],
        createdAt: START,
        updatedAt: START,
        ...fields,
    } as Task;
}

describe("answers recorded since a stale task's run ended", () => {
    test("are its own, its blocking hold's and its delegation's escalated hold's, never another task's in its project", () => {
        const answered = (answer: string, at: string, fields: Partial<Task> = {}): Partial<Task> => ({
            answer,
            answeredAt: at,
            updatedAt: at,
            ...fields,
        });
        const tasks = [
            entry("T1", { status: "active", agent: "remote:m2:bg_7", dispatchedAt: START, slices: ["m2/T7"] }),
            entry("T2", answered("45 ms", "2026-03-04T08:30:00.000Z", { blocks: "T1's integration" })),
            entry("T3", answered("call it Insights", "2026-03-04T08:31:00.000Z")),
            entry("T4", answered("ship it", "2026-03-04T08:32:00.000Z", { heldFrom: "m2/T7" })),
            entry("T5", answered("too early", "2026-03-04T08:10:00.000Z", { blocks: "T1" })),
        ];
        let found: StaleTask[] = [];
        const root = tempDir("stale-answers");
        inProcess(root, () => {
            found = staleTasks(tasks, {
                at: new Date("2026-03-04T09:00:00.000Z"),
                minutes: 15,
                runs: [],
                records: [
                    {
                        path: join(root, "data", "remote", "run.md"),
                        task: "T1",
                        runId: null,
                        finishedAt: ENDED,
                        lastLine: "merged",
                    },
                ],
            });
        });
        expect(found.map((stale) => [stale.id, stale.answers.map((answer) => answer.id)])).toEqual([
            ["T1", ["T2", "T4"]],
        ]);
    });
});

describe("a subagent that died with its lead session, no session recorded with it", () => {
    test("is listed for a re-dispatch that keeps its worktree, and the tick never restarts it", async () => {
        const box = machine();
        box.ok(["task", "add", "alpha", "build the report page"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        box.ok(["task", "start", "T1", "--agent", "T11Sub"], { now: START });
        // Its worktree, left on a detached HEAD, holds the dead subagent's uncommitted work.
        const worktree = join(box.root, "projects", ".worktrees", "alpha", "T1");
        mkdirSync(worktree, { recursive: true });
        writeFileSync(join(worktree, "half-done.ts"), "uncommitted\n");
        editBacklog(box, (tasks) => {
            const [t1] = tasks;
            if (t1 === undefined) throw new Error("T1 missing");
            expect(t1.agentSession).toBeUndefined();
            t1.workspace = { strategy: "worktree-per-task", path: worktree, branch: null, base: null };
        });
        // The lead's omp reported it running, then exited with it.
        const lead = Bun.spawn(["true"]);
        await lead.exited;
        mkdirSync(join(box.root, "state", "agents"), { recursive: true });
        writeFileSync(
            join(box.root, "state", "agents", "T11Sub.json"),
            JSON.stringify({ pid: lead.pid, at: "2026-03-04T08:05:00.000Z" }),
        );

        const at = { now: "2026-03-04T09:00:00.000Z" };
        const report = JSON.parse(box.ok(["fleet", "check", "--local", "--json"], at)) as {
            stale: { line: string; command: string }[];
        };
        expect(report.stale).toEqual([
            {
                line: `T1 (alpha) is active but its agent T11Sub died with its lead session (omp pid ${lead.pid} is gone, no end reported, no live run) since 55m ago (state/agents/T11Sub.json); no answer recorded since`,
                command: `re-dispatch it now (bin/toli spawn --task T1 --brief data/projects/alpha/briefs/T1.md, or bin/toli task start T1 --agent <id>), or hold/drop/done it; keep its workspace ${worktree}, which may hold its uncommitted work (git -C ${worktree} status first; never delete or reset it)`,
            },
        ]);
        const alive = box.toli(["task", "alive", "T1"], at);
        expect([alive.code, alive.stdout.trim()]).toEqual([
            1,
            `T1: no live jawan: agent T11Sub died with its lead session ${lead.pid} (no end reported)`,
        ]);

        box.ok(["job", "tick"], at);
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toEqual([]);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "T11Sub" });
        expect(readFileSync(join(worktree, "half-done.ts"), "utf8")).toBe("uncommitted\n");
    });
});
