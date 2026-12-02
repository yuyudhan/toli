// A scheduled job's run record (`job run-due`, src/jobs/headless.ts) is load, not a jawan: `resources` and
// `fleet status` count jawans in the digest's unit (spawn runs plus native subagents, against capacity.maxRuns) and
// list running jobs as jobs, so job records never put a machine over its jawan slots.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, fleet, ROOMY, remoteSnapshot } from "./fleet-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

type Snapshot = {
    activeRuns: number;
    activeJobs?: number;
    maxRuns: number;
    available: boolean;
    reasons: string[];
    queue: { jawansRunning: number; subagents?: number };
};

/** A `state/runs` load record held by this (live) test process. */
function loadRecord(box: Sandbox, record: { runId: string; task: string | null; title: string; job?: string }): void {
    const runs = join(box.root, "state", "runs");
    mkdirSync(runs, { recursive: true });
    const full = { pid: process.pid, from: "m1", startedAt: "2026-12-02T19:00:00.000Z", ...record };
    writeFileSync(join(runs, `${record.runId}.json`), JSON.stringify(full));
}

/** A running `bin/toli spawn` run on `task` under this (live) test process, as the digest lists it. */
function spawnRun(box: Sandbox, id: string, task: string): void {
    const jawans = join(box.root, "state", "jawans");
    mkdirSync(jawans, { recursive: true });
    const logPath = join(box.root, "data", "projects", "x", "runs", id, "output.log");
    const startedAt = "2026-12-02T19:00:00.000Z";
    const run = { id, task, project: "x", harness: "omp", status: "running", pid: process.pid, startedAt, logPath };
    writeFileSync(join(jawans, `${id}.json`), JSON.stringify({ ...run, supervisorPid: process.pid }));
}

/** Three scheduler slots, as `job run-due` records them: no task, the job's name. */
function threeJobs(box: Sandbox): void {
    for (const name of ["digest", "sweep", "watch"]) {
        loadRecord(box, { runId: `job-${name}`, task: null, title: `job ${name}`, job: name });
    }
}

function snapshot(box: Sandbox): Snapshot {
    return JSON.parse(box.ok(["resources", "--json"], { env: ENV })) as Snapshot;
}

describe("scheduled-job run records are jobs, not jawans", () => {
    test("one spawn run, one native subagent and three job slots: jawans 2 of 4, the three shown as jobs", () => {
        const box = fleet(remoteSnapshot("m2"), { ...ROOMY, maxRuns: 4 });
        withProject(box, "x");
        box.ok(["task", "add", "x", "spawned work"]);
        box.ok(["task", "add", "x", "subagent work"]);
        spawnRun(box, "j-1", "T1");
        box.ok(["task", "start", "T1", "--agent", "j-1"]);
        loadRecord(box, { runId: "j-1", task: "T1", title: "jawan omp T1" });
        box.ok(["task", "start", "T2", "--agent", "T2Sub"]);
        threeJobs(box);

        const resources = snapshot(box);
        expect(resources.queue).toMatchObject({ jawansRunning: 2, subagents: 1 });
        expect(resources).toMatchObject({ activeRuns: 1, activeJobs: 3, maxRuns: 4, available: true, reasons: [] });
        const line = box.ok(["resources"], { env: ENV });
        expect(line).toContain("m1 (this machine): available (");
        expect(line).toContain("jawans 2/4 (1 native subagent)");
        expect(line).toContain("jobs 3");
        expect(line).not.toContain("runs active");
        expect(line).not.toMatch(/runs \d+\/4/);
        expect(box.ok(["digest"], { env: ENV }).split("\n")).toContain("jawans 2/4 (1 native subagent)");
    });

    test("a jawan run recorded without a task still counts as a jawan; the jobs beside it do not", () => {
        const box = fleet(remoteSnapshot("m2"), { ...ROOMY, maxRuns: 1 });
        loadRecord(box, { runId: "exec-1", task: null, title: "work" });
        threeJobs(box);
        expect(snapshot(box)).toMatchObject({
            activeRuns: 1,
            activeJobs: 3,
            available: false,
            reasons: ["1 of 1 runs active"],
        });
    });
});
