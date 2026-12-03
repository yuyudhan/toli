// The machine, run records and readers the tick's re-dispatch tests share (tests/redispatch*.test.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOMY } from "./fleet-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

export const START = "2026-03-04T08:00:00.000Z";
export const BLOCKER = "j-20260304-075900-aaaa";
export const BRIEF = "TOLI_BRIEF v1\n\n# T1: build the report page\n";

export type RunRecord = {
    id: string;
    status: string;
    task: string | null;
    resumeOf?: string;
    resumeReason?: string;
    briefPath: string;
};
type TaskRecord = { id: string; status: string; agent?: string; question?: string; notes: string[] };

/**
 * Coordinator m1 with project alpha cloned and one jawan slot, held by a live run under this test process, so a
 * re-dispatch stays queued and nothing runs.
 */
export function machine(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "alpha");
    const config = join(box.root, "config", "machine.json");
    const current = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
    writeFileSync(config, JSON.stringify({ ...current, capacity: { ...ROOMY, maxRuns: 1 } }));
    box.stub("omp", "true");
    spawnRun(box, BLOCKER, { status: "running", supervisorPid: process.pid, pid: process.pid });
    return box;
}

/** A `bin/toli spawn` run record with its run dir and briefs. */
export function spawnRun(box: Sandbox, id: string, fields: Record<string, unknown>): void {
    const dir = join(box.root, "state", "jawans");
    const runDir = join(dir, id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "brief.base.md"), BRIEF);
    writeFileSync(join(runDir, "brief.md"), BRIEF);
    writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
            id,
            harness: "omp",
            task: null,
            project: null,
            work: null,
            model: null,
            cwd: join(box.root, "projects", "alpha"),
            runDir,
            briefPath: join(runDir, "brief.md"),
            logPath: join(runDir, "output.log"),
            command: "omp",
            maxMinutes: null,
            status: "failed",
            supervisorPid: null,
            pid: null,
            exitCode: null,
            signal: null,
            startedAt: START,
            endedAt: null,
            inbox: null,
            error: null,
            ...fields,
        }),
    );
}

export function runs(box: Sandbox): RunRecord[] {
    const dir = join(box.root, "state", "jawans");
    return readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as RunRecord);
}

export function task(box: Sandbox, id: string): TaskRecord {
    const tasks = JSON.parse(box.ok(["task", "list", "--json"])) as TaskRecord[];
    const found = tasks.find((entry) => entry.id === id);
    if (found === undefined) throw new Error(`no task ${id}`);
    return found;
}

/** Every inbox item; none when nothing was posted (a busy machine's fleet check posts nothing). */
export function inbox(box: Sandbox): string[] {
    const dir = join(box.root, "data", "inbox");
    return existsSync(dir) ? readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8")) : [];
}
