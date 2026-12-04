// A machine's work queue (docs/sardars.md): what ranks machines for new work, published in `resources --json`.
import { otherFleetMachines } from "../core/config.ts";
import { now } from "../core/util.ts";
import { type JawanRun, listRuns, RUNNING } from "../jawans/runs.ts";
import { delegatedAway, liveAgents, workingSubagent } from "../records/agents.ts";
import { loadBacklog, type Task } from "../records/backlog.ts";
import { waitsForSlot } from "../records/slot-wait.ts";
import { staleTaskMinutes } from "../records/stale.ts";
import { declinedProjects } from "./declines.ts";
import { currentFull, type Full } from "./full.ts";
import type { Placement } from "./placement.ts";
import { localPlacement } from "./placement-local.ts";
import { publishedRail, type Rail, railText } from "./rail.ts";

/**
 * The machine's work queue: its own backlog's queued, active and held tasks, and its jawans. `depth` is the work
 * waiting on or using its jawans: queued tasks + tasks parked for a free slot here (`slotWaits`,
 * src/records/slot-wait.ts) + running jawans + queued runs. `jawansRunning` counts the `bin/toli spawn` runs holding
 * a slot and the native harness subagents working on its tasks (`subagentJawans`), and `subagents` is that second
 * part. Other active tasks are not counted (a lead's bookkeeping tasks, work delegated elsewhere, a task waiting on
 * anything but a slot here). `agentsLive` counts every agent reporting it runs (`liveAgents`), tied to a task or not:
 * a machine with a running jawan or a live agent is working, never idle (src/fleet/oversight.ts).
 * Machines rank by `depth` per jawan slot (src/fleet/pick.ts). `full`: its lead takes no more work. `declines`: the
 * projects its lead takes no work of at all (`lead decline`, src/fleet/declines.ts), present only when there are any.
 * `rail`: it is a release rail (`lead rail`, or the landing rail of a project, src/fleet/rail.ts publishedRail) and
 * takes no builds or verifies, of every project (true) or the listed ones; absent when it is none. `offerable`: the
 * ids of the waiting tasks another lead may take off it (`movable`), each also in `openWork`; held tasks are never
 * among them.
 * The placement fields (src/fleet/placement.ts) are absent from machines on an older toli.
 */
export type Queue = {
    queued: number;
    /** Active tasks parked with `task wait` for a free slot here; absent from machines on an older toli. */
    slotWaits?: number;
    active: number;
    held: number;
    jawansRunning: number;
    /** The native subagent jawans among `jawansRunning`; absent from machines on an older toli. */
    subagents?: number;
    /** Agents reporting they run now, tied to a task or not; absent from machines on an older toli. */
    agentsLive?: number;
    jawansQueued: number;
    depth: number;
    full?: Full;
    declines?: string[];
    rail?: Rail;
    /** Absent from machines on an older toli. */
    offerable?: string[];
} & Placement;

/** The ids of the tasks a run of this machine works on, running or waiting for a slot. */
function workedByRuns(runs: JawanRun[]): Set<string> {
    return new Set(
        runs
            .filter((entry) => entry.status === "queued" || RUNNING.includes(entry.status))
            .flatMap((entry) => (entry.task === null ? [] : [entry.task])),
    );
}

/**
 * The tasks that wait for a jawan: queued, or parked for a free slot here (`waitsForSlot`), that no run of this machine
 * (running or waiting for a slot) works on and no other machine has (an open delegation). Only these count as queue and
 * only these are offered to another lead; `fleet check` and the idle-machine watchdog take their slot waits from here
 * too, so the three never disagree.
 */
export function waitingTasks(tasks: Task[] = loadBacklog().tasks, runs: JawanRun[] = listRuns()): Task[] {
    const working = workedByRuns(runs);
    const others = otherFleetMachines().map((machine) => machine.name);
    return tasks.filter(
        (task) =>
            (task.status === "queued" || waitsForSlot(task, others)) && !working.has(task.id) && !delegatedAway(task),
    );
}

/**
 * Whether another lead may take waiting `task` off this machine: not delegated here by another machine (work is never
 * bounced or delegated on by the balancer) and not pinned here (`task pin`).
 */
export function movable(task: Task): boolean {
    return task.delegatedBy === undefined && task.pinned === undefined;
}

/**
 * The native harness subagents working on this machine's tasks, one per distinct agent id: active tasks whose jawan
 * was recorded with `task start --agent <id>` (a native agent, src/records/agents.ts) and that is running now
 * (`workingSubagent`): the live lead session that recorded it has not seen it end, or, recorded outside a session, it
 * reports running or was recorded less than the grace minutes ago. A task waiting on something (`task wait`) counts
 * only while its subagent's own report says it runs: a jawan noting what it waits on while it works still holds its
 * slot. Left out: a task a live run works on (counted as that run), and one whose subagent ended, died with its session
 * or, outside a session, stopped reporting (oversight lists it for a re-dispatch, src/records/stale.ts). This is the
 * same agentState the stale-task check reads, so the two never disagree. A subagent recorded on no open task (a lead's
 * scout, reviewer or verifier) takes no jawan slot: its heavy work, if any, waits for a heavy-build slot (the cargo
 * shim, the Node preload, the bun shim), and counting it would put a lead at cap with one helper, or deadlock a helper
 * that waits on a run it spawned.
 */
export function subagentJawans(
    tasks: Task[],
    runs: JawanRun[],
    at: Date = now(),
    graceMinutes: number = staleTaskMinutes(),
): number {
    const working = workedByRuns(runs);
    const agents = new Set(
        tasks.flatMap((task) => (!working.has(task.id) && workingSubagent(task, at, graceMinutes) ? [task.agent] : [])),
    );
    return agents.size;
}

/** This machine's queue, from its own backlog (`tasks`, read here when not given) and jawan run records. */
export function localQueue(tasks: Task[] = loadBacklog().tasks): Queue {
    const count = (status: string): number => tasks.filter((task) => task.status === status).length;
    const runs = listRuns();
    const waiting = waitingTasks(tasks, runs);
    const queued = waiting.filter((task) => task.status === "queued").length;
    const slotWaits = waiting.length - queued;
    const subagents = subagentJawans(tasks, runs);
    const jawansRunning = runs.filter((entry) => RUNNING.includes(entry.status)).length + subagents;
    const jawansQueued = runs.filter((entry) => entry.status === "queued").length;
    const full = currentFull();
    const declines = declinedProjects();
    const rail = publishedRail();
    return {
        queued,
        slotWaits,
        active: count("active"),
        held: count("held"),
        jawansRunning,
        subagents,
        agentsLive: liveAgents(now(), staleTaskMinutes()),
        jawansQueued,
        depth: waiting.length + jawansRunning + jawansQueued,
        ...(full === null ? {} : { full }),
        ...(declines.length === 0 ? {} : { declines }),
        ...(rail === null ? {} : { rail }),
        offerable: waiting.filter(movable).map((task) => task.id),
        ...localPlacement(tasks),
    };
}

/** Queue depth per jawan slot, to two decimals: what ranks machines. */
export function perSlot(depth: number, slots: number): number {
    return Math.round((depth / Math.max(1, slots)) * 100) / 100;
}

/**
 * `queue <depth> (<q> queued[ + <s> waiting for a slot], <r> running + <w> waiting; <a> active, <h> held)`, or
 * `queue unknown`. The slot waits show only when there are any.
 */
export function queueText(queue: Queue | null): string {
    if (queue === null) return "queue unknown";
    const slotWaits = queue.slotWaits ?? 0;
    const waits = slotWaits === 0 ? "" : ` + ${slotWaits} waiting for a slot`;
    const text = `queue ${queue.depth} (${queue.queued} queued${waits}, ${queue.jawansRunning} running + ${queue.jawansQueued} waiting; ${queue.active} active, ${queue.held} held)`;
    const railed = queue.rail === undefined ? text : `${railText(queue.rail)}; ${text}`;
    return queue.full === undefined ? railed : `full: ${queue.full.reason}; ${railed}`;
}

/**
 * The machine's jawans against its jawan slots (`capacity.maxRuns`): `jawans <n>/<slots>`, with the native subagent
 * jawans among them, and `jawans at cap <n>/<slots> (...): queue instead` once every slot is taken. Native subagents
 * share the cap with `bin/toli spawn` runs: a lead at cap queues new work (`bin/toli task add`, or `bin/toli spawn`,
 * which queues the run) instead of starting another subagent.
 */
export function slotText(queue: Pick<Queue, "jawansRunning" | "subagents">, slots: number): string {
    const subagents = queue.subagents ?? 0;
    const native = subagents === 0 ? "" : ` (${subagents} native subagent${subagents === 1 ? "" : "s"})`;
    const count = `${queue.jawansRunning}/${slots}`;
    return queue.jawansRunning >= slots ? `jawans at cap ${count}${native}: queue instead` : `jawans ${count}${native}`;
}
