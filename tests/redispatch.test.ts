// T1783: an active task whose jawan died (a reboot, a dead lead session) is re-dispatched by the tick once, with the
// same brief and the answers recorded since; a second death holds it. T1243: a task that waits on something is never
// re-dispatched (a parked subagent: redispatch-parked.test.ts).
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadBacklog, type Task } from "../src/records/backlog.ts";
import { redispatchDeadRuns } from "../src/records/redispatch.ts";
import { editBacklog } from "./fleet-fixture.ts";
import { inProcess, type Sandbox } from "./helpers.ts";
import { BLOCKER, BRIEF, inbox, machine, type RunRecord, runs, START, spawnRun, task } from "./redispatch-fixture.ts";

const DEAD = "j-20260304-080000-bbbb";
/** What a run whose supervisor died with the machine records (src/jawans/death.ts orphanCause). */
const ORPHANED =
    "the supervisor exited without recording an outcome: no cause found in the journal or the logs; its harness (pid 999999) is gone too";

/** T1 on alpha, worked by run DEAD (recorded with `fields`), and the answer to T2's hold, which blocks T1, recorded after it ended. */
function deadTask(box: Sandbox, fields: Record<string, unknown>): void {
    box.ok(["task", "add", "alpha", "build the report page"]);
    box.ok(["task", "add", "alpha", "pick the database"]);
    spawnRun(box, DEAD, { task: "T1", project: "alpha", endedAt: "2026-03-04T08:10:00.000Z", ...fields });
    box.ok(["task", "start", "T1", "--agent", DEAD], { now: START });
    box.ok(
        [
            "task",
            "hold",
            "T2",
            "--question",
            "postgres or sqlite?",
            "--option",
            "pg => postgres",
            "--option",
            "lite => sqlite",
            "--blocks",
            "T1's report page",
        ],
        {
            now: START,
        },
    );
    box.ok(["task", "answer", "T2", "postgres"], { now: "2026-03-04T08:20:00.000Z" });
}

describe("the tick re-dispatches a task whose jawan died, once", () => {
    test("a run that died with its machine is continued with its brief and the answers since; a second death holds it", () => {
        const box = machine();
        deadTask(box, { error: ORPHANED });
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        const next = runs(box).find((run) => run.resumeOf === DEAD);
        expect(next).toMatchObject({ status: "queued", resumeReason: "died" });
        const brief = readFileSync(next?.briefPath ?? "", "utf8");
        expect(brief).toStartWith(BRIEF.trimEnd());
        expect(brief).toContain(`The previous run of this brief (${DEAD}) died: ${ORPHANED} without writing a report.`);
        expect(brief).toContain("was started by toli, once, because the run died");
        expect(brief).toContain('- T2 (2026-03-04T08:20:00.000Z): "postgres"');
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: next?.id });
        expect(inbox(box).some((item) => item.includes("active task has no live run"))).toBe(false);
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
            `T1: re-dispatched as ${next?.id} (queued)`,
        );

        // The re-dispatched run dies too (killed by a signal toli did not send): the task is held, not re-dispatched.
        const record = join(box.root, "state", "jawans", `${next?.id}.json`);
        const died = {
            status: "failed",
            signal: "SIGKILL",
            error: "killed by SIGKILL",
            endedAt: "2026-03-04T09:01:00.000Z",
        };
        writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...died }));
        const before = runs(box).length;
        box.ok(["job", "tick"], { now: "2026-03-04T09:30:00.000Z" });
        expect(runs(box)).toHaveLength(before);
        const held = task(box, "T1");
        expect(held.status).toBe("held");
        expect(held.question).toContain(`T1's jawan died: killed by SIGKILL, after toli had re-dispatched it once`);
    });

    test("a re-dispatched run that worked longer than an hour before dying is re-dispatched again, not held", () => {
        const box = machine();
        deadTask(box, { error: ORPHANED });
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        const next = runs(box).find((run) => run.resumeOf === DEAD);
        const record = join(box.root, "state", "jawans", `${next?.id}.json`);
        // A long-lived rail: it ran for two hours, then the machine rebooted under it.
        const died = { status: "failed", error: ORPHANED, endedAt: "2026-03-04T11:00:00.000Z" };
        writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...died }));
        box.ok(["job", "tick"], { now: "2026-03-04T11:20:00.000Z" });
        const again = runs(box).find((run) => run.resumeOf === next?.id);
        expect(again).toMatchObject({ status: "queued", resumeReason: "died" });
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: again?.id });
    });

    test("a subagent whose omp is gone is re-dispatched; so is the lead's next one that dies", async () => {
        const box = machine();
        box.ok(["task", "add", "alpha", "release rail: merge, gate, tag"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        const agents = join(box.root, "state", "agents");
        mkdirSync(agents, { recursive: true });
        const omp = Bun.spawn(["true"]);
        await omp.exited;
        /** Native subagent `agent`, recorded at `start`, reported ended at `end` by an omp that has exited since. */
        const subagentEnded = (agent: string, start: string, end: string): void => {
            box.ok(["task", "start", "T1", "--agent", agent], { now: start });
            writeFileSync(join(agents, `${agent}.json`), JSON.stringify({ pid: omp.pid, at: end, endedAt: end }));
        };
        subagentEnded("Rail1", START, "2026-03-04T08:10:00.000Z");
        // Nothing closed or re-dispatched the task, and no session can revive it: 15 stale minutes later toli does.
        box.ok(["job", "tick"], { now: "2026-03-04T08:20:00.000Z" });
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
        box.ok(["job", "tick"], { now: "2026-03-04T08:26:00.000Z" });
        const first = runs(box).find((run) => run.id !== BLOCKER);
        expect(first).toMatchObject({ status: "queued" });
        expect(readFileSync(first?.briefPath ?? "", "utf8")).toContain(
            "its agent Rail1 ended at 2026-03-04T08:10:00.000Z while its task stayed active",
        );
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: first?.id });

        // The lead takes the task back with a subagent of its own, which dies too: a fresh death, not toli's re-dispatch
        // dying again, so it is re-dispatched rather than held.
        const record = join(box.root, "state", "jawans", `${first?.id}.json`);
        const stopped = { status: "killed", endedAt: "2026-03-04T08:30:00.000Z" };
        writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...stopped }));
        subagentEnded("Rail2", "2026-03-04T08:31:00.000Z", "2026-03-04T08:40:00.000Z");
        box.ok(["job", "tick"], { now: "2026-03-04T08:56:00.000Z" });
        const second = runs(box).find((run) => run.id !== BLOCKER && run.id !== first?.id);
        expect(second).toMatchObject({ status: "queued" });
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: second?.id });
    });

    test("a task that waits on something is never re-dispatched, though its run died", () => {
        const box = machine();
        deadTask(box, { error: ORPHANED });
        box.ok(["task", "wait", "T1", "--on", "the merge of PR 7"], { now: "2026-03-04T08:30:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: DEAD });
    });

    test("a wait recorded after the tick read the backlog still stops the re-dispatch", () => {
        const box = machine();
        deadTask(box, { error: ORPHANED });
        let read: Task[] = [];
        inProcess(box.root, () => {
            read = loadBacklog().tasks;
        });
        box.ok(["task", "wait", "T1", "--on", "the merge of PR 7"], { now: "2026-03-04T08:59:00.000Z" });
        let lines: string[] = [];
        inProcess(box.root, () => {
            lines = redispatchDeadRuns(read, new Date("2026-03-04T09:00:00.000Z"));
        });
        expect(lines.filter((line) => line.startsWith("T1:"))).toEqual([]);
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: DEAD });
    });

    // T653: the subagent ended hours ago while its lead kept the task active and waited on a slice delegated to another
    // machine. The slice's result wakes the lead, so the stale minutes run from that result, not from the old end.
    test("a task whose slice just came back is its lead's: the stale minutes run from the slice's result", async () => {
        const box = machine();
        box.ok(["task", "add", "alpha", "ship the report page"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        const agents = join(box.root, "state", "agents");
        mkdirSync(agents, { recursive: true });
        const dead = Bun.spawn(["true"]);
        await dead.exited;
        /** Subagent `agent` of lead `pid` ended at 08:10; slice m2/T9 reported done at `back`, ending T1's wait. */
        const sliceBack = (agent: string, pid: number, back: string): void => {
            box.ok(["task", "start", "T1", "--agent", agent], { now: START });
            writeFileSync(
                join(agents, `${agent}.json`),
                JSON.stringify({ pid, at: "2026-03-04T08:10:00.000Z", endedAt: "2026-03-04T08:10:00.000Z" }),
            );
            editBacklog(box, (tasks) => {
                const t1 = tasks.find((entry) => entry.id === "T1");
                if (t1 === undefined) return;
                t1.agentSession = { agent, pid };
                t1.slices = ["m2/T9"];
                t1.delegates = { "m2/T9": { status: "done", updatedAt: back, notes: 1 } };
                delete t1.waitingOn;
            });
        };

        // Its lead session lives: seconds after the slice's result, nothing is re-dispatched.
        sliceBack("Lead1", process.pid, "2026-03-04T11:00:00.000Z");
        box.ok(["job", "tick"], { now: "2026-03-04T11:00:05.000Z" });
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: "Lead1" });

        // Its lead session is gone: the grace restarts from the slice's result, then the task is re-dispatched.
        sliceBack("Lead2", dead.pid, "2026-03-04T12:00:00.000Z");
        box.ok(["job", "tick"], { now: "2026-03-04T12:10:00.000Z" });
        expect(runs(box).filter((run) => run.id !== BLOCKER)).toHaveLength(0);
        box.ok(["job", "tick"], { now: "2026-03-04T12:16:00.000Z" });
        const next = runs(box).find((run) => run.id !== BLOCKER);
        expect(next).toMatchObject({ status: "queued" });
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: next?.id });
    });

    test("a subagent that died with its lead session gets a spawn run of the task's brief and the answers since", async () => {
        const box = machine();
        box.ok(["task", "add", "alpha", "build the report page"]);
        box.ok(["task", "add", "alpha", "pick the database"]);
        const briefs = join(box.root, "data", "projects", "alpha", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        box.ok(["task", "start", "T1", "--agent", "T11Sub"], { now: START });
        const session = Bun.spawn(["true"]);
        await session.exited;
        editBacklog(box, (tasks) => {
            const t1 = tasks.find((entry) => entry.id === "T1");
            if (t1 !== undefined) t1.agentSession = { agent: "T11Sub", pid: session.pid };
        });
        box.ok(
            [
                "task",
                "hold",
                "T2",
                "--question",
                "postgres or sqlite?",
                "--option",
                "pg => postgres",
                "--option",
                "lite => sqlite",
                "--blocks",
                "T1's report page",
            ],
            {
                now: START,
            },
        );
        box.ok(["task", "answer", "T2", "postgres"], { now: "2026-03-04T08:20:00.000Z" });
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        const next = runs(box).find((run) => run.id !== BLOCKER);
        expect(next).toMatchObject({ status: "queued" });
        const brief = readFileSync(next?.briefPath ?? "", "utf8");
        expect(brief).toStartWith(BRIEF.trimEnd());
        expect(brief).toContain("## RE-DISPATCHED (toli, once)");
        expect(brief).toContain(
            `The previous jawan on T1 stopped before writing its report: its agent T11Sub died with its lead session ${session.pid}.`,
        );
        expect(brief).toContain('- T2 (2026-03-04T08:20:00.000Z): "postgres"');
        const t1 = task(box, "T1");
        expect(t1).toMatchObject({ status: "active", agent: next?.id });
        expect(t1.notes.at(-1)).toContain(`re-dispatched by toli as ${next?.id}`);
    });

    test("a run that failed on its own is left to the lead: posted as stale, never re-dispatched", () => {
        const box = machine();
        deadTask(box, { error: "the harness printed only errors, no report", exitCode: 1 });
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: DEAD });
        expect(inbox(box).some((item) => item.startsWith("# 1 active task has no live run"))).toBe(true);
    });

    test("a machine marked full re-dispatches nothing", () => {
        const box = machine();
        deadTask(box, { error: ORPHANED });
        box.ok(["lead", "full", "--reason", "coordination only"]);
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(task(box, "T1")).toMatchObject({ status: "active", agent: DEAD });
    });
});

describe("the tick backs off a run stopped on a rate/usage limit, then resumes it", () => {
    test("30 minutes after the stop, doubling per limit stop in a row, never held", () => {
        const box = machine();
        deadTask(box, { error: "stopped on a rate/usage limit", exitCode: 1 });
        const resumed = (): RunRecord[] => runs(box).filter((run) => run.resumeReason === "rate/usage limit");
        // Ended 08:10: stale at 08:25, but the back-off holds it until 08:40.
        box.ok(["job", "tick"], { now: "2026-03-04T08:35:00.000Z" });
        expect(resumed()).toHaveLength(0);
        box.ok(["job", "tick"], { now: "2026-03-04T08:41:00.000Z" });
        expect(resumed()).toHaveLength(1);
        const first = resumed()[0];
        expect(first).toMatchObject({ resumeOf: DEAD, status: "queued" });
        expect(readFileSync(first?.briefPath ?? "", "utf8")).toContain(
            "was started by toli after a 30-minute back-off",
        );
        // The continuation hits the limit too: 60 minutes this time.
        const record = join(box.root, "state", "jawans", `${first?.id}.json`);
        const stopped = {
            status: "failed",
            error: "stopped on a rate/usage limit",
            endedAt: "2026-03-04T09:00:00.000Z",
        };
        writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ...stopped }));
        box.ok(["job", "tick"], { now: "2026-03-04T09:45:00.000Z" });
        expect(resumed()).toHaveLength(1);
        box.ok(["job", "tick"], { now: "2026-03-04T10:01:00.000Z" });
        expect(resumed()).toHaveLength(2);
        expect(resumed().find((run) => run.resumeOf === first?.id)).toBeDefined();
        expect(task(box, "T1").status).toBe("active");
    });
});

// T464: toli's own continuation of a dead run and a lead's `spawn --task` never leave a task with two live runs.
describe("a dead run's continuation and the lead's spawn for its task exclude each other", () => {
    /** The live runs (queued, starting, running) working on `id`. */
    const live = (box: Sandbox, id: string): RunRecord[] =>
        runs(box).filter((run) => run.task === id && ["queued", "starting", "running"].includes(run.status));
    /** The lead's `bin/toli spawn --task <id>` of a scout brief; its output, or its refusal on stderr. */
    const leadSpawn = (box: Sandbox, id: string, extra: string[] = []): { code: number; stderr: string } => {
        const brief = join(box.root, "lead-brief.md");
        writeFileSync(brief, `${BRIEF}\nBrowser: none\n`);
        const result = box.toli(
            ["spawn", "--task", id, "--work", "scout", "--harness", "omp", "--brief", brief, ...extra],
            { now: "2026-03-04T08:30:00.000Z" },
        );
        return { code: result.code, stderr: result.stderr };
    };
    /** T1 worked by DEAD, which died with the machine; T2 names the same dead run as its agent. */
    const deadRun = (box: Sandbox): void => {
        box.ok(["task", "add", "alpha", "build the report page"]);
        box.ok(["task", "add", "alpha", "wire the report page"]);
        spawnRun(box, DEAD, { task: "T1", project: "alpha", endedAt: "2026-03-04T08:10:00.000Z", error: ORPHANED });
        box.ok(["task", "start", "T1", "--agent", DEAD], { now: START });
        box.ok(["task", "start", "T2", "--agent", DEAD], { now: START });
    };

    test("dead run, then the lead's spawn, then toli's continuation attempts: one live run", () => {
        const box = machine();
        deadRun(box);
        expect(leadSpawn(box, "T1").code).toBe(0);
        const [lead] = live(box, "T1");
        expect(lead).toBeDefined();
        // T3 names a dead run with no task id that ended on its own (not re-dispatched), while BLOCKER, a live run
        // with no task id, runs: T3 is listed without a hint naming that unrelated run.
        box.ok(["task", "add", "alpha", "tidy the report page"]);
        spawnRun(box, "j-20260304-080100-cccc", {
            project: "alpha",
            endedAt: "2026-03-04T08:10:00.000Z",
            error: "the harness printed only errors, no report",
            exitCode: 1,
        });
        box.ok(["task", "start", "T3", "--agent", "j-20260304-080100-cccc"], { now: START });
        // The tick, past the stale grace for both tasks naming the dead run, continues nothing.
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(live(box, "T1").map((run) => run.id)).toEqual([lead?.id ?? ""]);
        // T2 names the same dead run, and T1's live run's brief may not cover it: listed, naming T1's live run.
        const posted = inbox(box).find((item) => item.includes("no live run"));
        expect(posted).toContain(`T2 (alpha) is active but its run ${DEAD} ended`);
        expect(posted).toContain(`its last run worked on T1, which has live run ${lead?.id}`);
        expect(posted).not.toContain("T1 (alpha) is active");
        const t3 = posted?.split("\n").find((line) => line.includes("T3 (alpha) is active"));
        expect(t3).toContain("its run j-20260304-080100-cccc ended");
        expect(t3).not.toContain("its last run worked on");
        // The lead's own continuation of the dead run is refused while the task has a live run.
        const resumed = box.toli(["resume", DEAD]);
        expect(resumed.code).not.toBe(0);
        expect(resumed.stderr).toContain(`T1 already has a live jawan: ${lead?.id}`);
        expect(runs(box).some((run) => run.resumeOf === DEAD)).toBe(false);
        expect(live(box, "T1")).toHaveLength(1);
    });

    test("dead run, then toli's continuation, then the lead's spawn: refused, and --replace keeps one live run", () => {
        const box = machine();
        deadRun(box);
        box.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
        const continued = live(box, "T1");
        expect(continued).toHaveLength(1);
        expect(continued[0]).toMatchObject({ resumeOf: DEAD, status: "queued" });
        const refused = leadSpawn(box, "T1");
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(`T1 already has a live jawan: ${continued[0]?.id}`);
        expect(live(box, "T1")).toHaveLength(1);
        expect(leadSpawn(box, "T1", ["--replace"]).code).toBe(0);
        const now = live(box, "T1");
        expect(now).toHaveLength(1);
        expect(now[0]?.id).not.toBe(continued[0]?.id);
        box.ok(["job", "tick"], { now: "2026-03-04T09:30:00.000Z" });
        expect(live(box, "T1").map((run) => run.id)).toEqual([now[0]?.id ?? ""]);
    });
});
