// A coordinator sandbox with a stubbed fleet (ssh, vm_stat), shared by the fleet and remote tests.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, SSH_STUB_ARGS, sandbox, withProject } from "./helpers.ts";

/** Thresholds loose enough that this test host is always available, whatever its real load and memory. */
export const ROOMY = { maxRuns: 50, maxLoadPerCpu: 1000, minMemAvailableMB: 0 };

/** 1 GiB "available" memory from a stubbed vm_stat, so memory never depends on the test host. */
export const VM_STAT = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                               262144.
Pages active:                                  1.
Pages inactive:                                0.
Pages speculative:                             0.
Pages throttled:                               0.
Pages wired down:                              1.
Pages purgeable:                               0.`;

export const ENV = { TOLI_PLATFORM: "darwin" };

export function remoteSnapshot(machine: string, overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        machine,
        platform: "linux",
        cpus: 8,
        load1: 1,
        load5: 1,
        memTotalMB: 16000,
        memAvailableMB: 8000,
        diskFreeGB: 100,
        activeRuns: 0,
        maxRuns: 2,
        maxLoadPerCpu: 0.8,
        projects: [],
        available: true,
        reasons: [],
        at: "2026-10-29T00:00:00.000Z",
        queue: { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0 },
        ...overrides,
    });
}

/**
 * Coordinator m1 with fleet machines m2 (answers `resources --json` with `m2Snapshot`) and m3 (ssh fails until
 * `m3Answers` gives it a snapshot). Every ssh invocation is appended to `.ssh.log`.
 */
export function fleet(m2Snapshot: string, capacity: Record<string, number> = ROOMY): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const machinePath = join(box.root, "config", "machine.json");
    writeFileSync(machinePath, JSON.stringify({ ...JSON.parse(readFileSync(machinePath, "utf8")), capacity }));
    writeFileSync(
        join(box.root, "config", "fleet.json"),
        JSON.stringify({
            machines: [
                { name: "m1", ssh: "host1", root: "/srv/toli" },
                { name: "m2", ssh: "host2", root: "/srv/toli" },
                { name: "m3", ssh: "host3", root: "/srv/toli" },
            ],
        }),
    );
    writeFileSync(join(box.root, ".m2.json"), m2Snapshot);
    box.stub("vm_stat", `cat <<'EOF'\n${VM_STAT}\nEOF`);
    box.stub(
        "ssh",
        [
            `printf '%s\\n' "$*" >> "${join(box.root, ".ssh.log")}"`,
            SSH_STUB_ARGS,
            'case "$host" in',
            `  host2) case "$cmd" in *"resources --json"*) cat "${join(box.root, ".m2.json")}" ;; *) cat >/dev/null; echo "ran on m2" ;; esac ;;`,
            `  host3) if [ -f "${join(box.root, ".m3.json")}" ]; then case "$cmd" in *"resources --json"*) cat "${join(box.root, ".m3.json")}" ;; *) cat >/dev/null; echo "ran on m3" ;; esac; exit 0; fi`,
            "         echo 'ssh: connect to host host3 port 22: Connection refused' >&2; exit 255 ;;",
            "  *) echo 'ssh: connect to host host3 port 22: Connection refused' >&2; exit 255 ;;",
            "esac",
        ].join("\n"),
    );
    return box;
}

export function sshLog(box: Sandbox): string {
    const path = join(box.root, ".ssh.log");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Make m3 reachable: it answers `resources --json` with `snapshot`. */
export function m3Answers(box: Sandbox, snapshot: string): void {
    writeFileSync(join(box.root, ".m3.json"), snapshot);
}

type BacklogTask = { id: string; status: string; [field: string]: unknown };

/** Rewrite the sandbox's backlog tasks in place (fields no command sets directly). */
export function editBacklog(box: Sandbox, change: (tasks: BacklogTask[]) => void): void {
    const path = join(box.root, "data", "backlog.json");
    const backlog: { tasks: BacklogTask[] } = JSON.parse(readFileSync(path, "utf8"));
    change(backlog.tasks);
    writeFileSync(path, JSON.stringify(backlog));
}

/** A `bin/toli spawn` run record `id` on `task`, running under this (live) test process. */
export function liveRun(box: Sandbox, id: string, task: string): void {
    const jawans = join(box.root, "state", "jawans");
    mkdirSync(jawans, { recursive: true });
    const startedAt = "2026-11-10T09:00:00.000Z";
    const run = { id, task, status: "running", supervisorPid: process.pid, pid: process.pid, startedAt };
    writeFileSync(join(jawans, `${id}.json`), JSON.stringify(run));
}

/** The sandbox machine's queue as `resources --json` publishes it. */
export function resourcesQueue(box: Sandbox): Record<string, unknown> {
    const resources: { queue: Record<string, unknown> } = JSON.parse(box.ok(["resources", "--json"], { env: ENV }));
    return resources.queue;
}

/** The sandbox machine's queue as `resources --json` publishes it at `now`. */
export function queueAt(box: Sandbox, now: string): Record<string, unknown> {
    const resources: { queue: Record<string, unknown> } = JSON.parse(
        box.ok(["resources", "--json"], { env: ENV, now }),
    );
    return resources.queue;
}

/** What the omp extension writes for a running subagent (state/agents/<id>.json): its omp pid and last report. */
export function agentReport(box: Sandbox, id: string, report: { pid: number; at: string; endedAt?: string }): void {
    const dir = join(box.root, "state", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(report));
}

/** What the omp extension writes when it watches omp `pid`'s subagents (state/agent-sessions/<pid>.json). */
export function reportingSession(box: Sandbox, pid: number): void {
    const dir = join(box.root, "state", "agent-sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, `${pid}.json`),
        JSON.stringify({ pid, startedAt: "2026-03-04T07:00:00.000Z", watches: true }),
    );
}

/** Coordinator m1 with two jawan slots, project x cloned, and `tasks` queued tasks on it; m2's queue is empty. */
export function twoSlots(tasks: number): Sandbox {
    const box = fleet(
        remoteSnapshot("m2", { queue: { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0 } }),
        { ...ROOMY, maxRuns: 2 },
    );
    withProject(box, "x");
    for (let n = 1; n <= tasks; n++) box.ok(["task", "add", "x", `task ${n}`]);
    return box;
}

/** Project `local-only`, cloned here with no git URL registered (another machine cannot clone it), and a task on it. */
export function withLocalOnlyTask(box: Sandbox): void {
    withProject(box, "local-only");
    const path = join(box.root, "data", "projects.json");
    const registry: { projects: { name: string; url: string }[] } = JSON.parse(readFileSync(path, "utf8"));
    for (const project of registry.projects) if (project.name === "local-only") project.url = "";
    writeFileSync(path, JSON.stringify(registry));
    box.ok(["task", "add", "local-only", "bound here"]);
}
