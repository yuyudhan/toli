// Work nobody moves, found from the backlog itself (docs/how-it-works.md "Buried work"): a held task whose answer is
// recorded, or an answered active task no run took up since (`resume`); a delegation whose owner machine was removed
// or has not been heard from for OWNER_SILENT_MS (`rehome`); and an active task whose delegations all closed while
// nothing else works on it (`child-closed`). The digest's Next block and `fleet check` print these lines, so none of it
// sits unseen. Active tasks whose last run ended with no task update since (`orphans`) get one line for all only where
// their own stale lines are not shown: past the Next block's list limit (orphansLine).
import { loadFleet } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { readJson } from "../core/util.ts";
import type { Task } from "./backlog.ts";
import { type DelegateState, splitFleetId } from "./delegation-report.ts";
import { liveDelegations } from "./placement.ts";
import { redispatchCommand, type StaleTask } from "./stale.ts";

/** How long a delegation's owner may go unheard before its open delegations are offered for a re-home. */
export const OWNER_SILENT_MS = 2 * 3_600_000;

/**
 * The run's end and the task's last change can be written by the same command a moment apart (a `task start` that
 * records the agent also stamps the task), so a change within this much of the run's end is not a later update.
 */
const SAME_UPDATE_MS = 60_000;

export type BuriedKind = "resume" | "rehome" | "orphans" | "child-closed";

/** One finding: the task ids it names, the line saying what is buried, and the command that moves it. */
export type Buried = { kind: BuriedKind; ids: string[]; line: string; command: string };

/**
 * What this machine knows of other machines: the fleet's and the active peers' names, the revoked peers', and when
 * each was last heard from (ms): a fleet probe's snapshot (state/fleet-seen.json) or a pull here
 * (state/pullers.json), whichever is later.
 */
export type OwnerSeen = { known: Set<string>; revoked: Set<string>; heard: Map<string, number> };

type PeerEntry = { name?: unknown; status?: unknown };

/** This machine's OwnerSeen, read from its config and state files. */
export function ownerSeen(): OwnerSeen {
    const peers = readJson<{ peers?: PeerEntry[] }>(paths.peers(), {}).peers ?? [];
    const named = (status: string) =>
        peers.flatMap((peer) => (typeof peer.name === "string" && peer.status === status ? [peer.name] : []));
    const heard = new Map<string, number>();
    const hear = (machine: string, at: number) => {
        if (Number.isFinite(at) && at > (heard.get(machine) ?? 0)) heard.set(machine, at);
    };
    for (const [machine, seen] of Object.entries(readJson<Record<string, { at?: unknown }>>(paths.fleetSeen(), {})))
        if (typeof seen.at === "string") hear(machine, Date.parse(seen.at));
    for (const [machine, at] of Object.entries(readJson<Record<string, unknown>>(paths.pullers(), {})))
        if (typeof at === "number") hear(machine, at);
    return {
        known: new Set([...loadFleet().machines.map((machine) => machine.name), ...named("active")]),
        revoked: new Set(named("revoked")),
        heard,
    };
}

function ago(at: Date, ms: number): string {
    const minutes = Math.max(0, Math.round((at.getTime() - ms) / 60_000));
    return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

/**
 * Why `machine`, the owner of a delegation whose last report is `state`, cannot be counted on, or null while it is
 * alive (or never heard from, so nothing says it died). A report from the owner itself counts as hearing from it.
 */
export function ownerGone(machine: string, state: DelegateState | undefined, seen: OwnerSeen, at: Date): string | null {
    if (seen.revoked.has(machine)) return `${machine} was removed as a peer`;
    if (!seen.known.has(machine)) return `${machine} is no longer in the fleet or a paired peer`;
    const last = seen.heard.get(machine);
    if (last === undefined) return null;
    const reported = state === undefined ? 0 : Date.parse(state.updatedAt);
    const heard = Math.max(last, Number.isNaN(reported) ? 0 : reported);
    if (at.getTime() - heard < OWNER_SILENT_MS) return null;
    return `${machine} not heard from for ${ago(at, heard)}`;
}

/** This machine's open tasks with a delegation still open on `machine`, as `[task, fleet id]` pairs. */
export function openDelegationsTo(tasks: Task[], machine: string): Array<[Task, string]> {
    return tasks.flatMap((task) =>
        task.status === "done" || task.status === "dropped"
            ? []
            : liveDelegations(task)
                  .filter((fid) => splitFleetId(fid).machine === machine && task.delegates?.[fid]?.status !== "done")
                  .map((fid): [Task, string] => [task, fid]),
    );
}

/** The command that takes a delegation off a gone owner, so its task is placed again. */
export function rehomeCommand(fid: string): string {
    return `bin/toli task rehome ${fid} --reason "<why>" (its task is queued again for another machine), or bin/toli talk ${splitFleetId(fid).machine ?? "<machine>"} if it is only asleep`;
}

function resumeHeld(task: Task, at: Date): Buried | null {
    if (task.status !== "held" || task.answer === undefined) return null;
    if ((task.answeredAt ?? "") < (task.heldAt ?? "")) return null;
    const when = task.answeredAt === undefined ? "" : ` ${ago(at, Date.parse(task.answeredAt))} ago`;
    return {
        kind: "resume",
        ids: [task.id],
        line: `resume now: ${task.id} (${task.project}) is still held, but its answer "${task.answer}" was recorded${when}`,
        command: `bin/toli task answer ${task.id} "${task.answer}" releases it; then dispatch it with the answer in its brief (toli-dispatch skill)`,
    };
}

function resumeAnswered(task: Task, stale: StaleTask, at: Date): Buried | null {
    if (stale.reason === "waiting" || task.answeredAt === undefined) return null;
    if (task.answeredAt <= (task.dispatchedAt ?? task.startedAt ?? "")) return null;
    return {
        kind: "resume",
        ids: [task.id],
        line: `resume now: ${task.id} (${task.project}) was answered ${ago(at, Date.parse(task.answeredAt))} ago${task.answer === undefined ? "" : ` ("${task.answer}")`} and no run took it up since`,
        command: redispatchCommand(stale),
    };
}

/** Whether the task's last run ended and nothing updated the task after that end. */
function orphaned(stale: StaleTask): boolean {
    if (stale.reason === "waiting" || stale.reason === "none" || stale.endedAt === null) return false;
    return Date.parse(stale.changedAt) <= Date.parse(stale.endedAt) + SAME_UPDATE_MS;
}

function childClosed(task: Task): Buried | null {
    const children = task.delegatedTo ?? [];
    if (task.status !== "active" || children.length === 0 || task.waitingOn !== undefined) return null;
    if (task.agent !== undefined && !children.includes(task.agent)) return null;
    if (liveDelegations(task).some((fid) => task.delegates?.[fid]?.status !== "done")) return null;
    const closed = children.map((fid) => {
        const state = task.delegates?.[fid];
        if (state?.handedBack !== undefined) return `${fid} handed back (${state.handedBack})`;
        return `${fid} ${state?.forwarded === true ? "forwarded and closed" : (state?.status ?? "closed")}`;
    });
    return {
        kind: "child-closed",
        ids: [task.id],
        line: `child closed: ${task.id} (${task.project}) is active, but every delegation of it closed (${closed.join("; ")}) and nothing else works on it`,
        command: `close or continue: bin/toli task done ${task.id} --report <the child's report> when they did the work, bin/toli task drop ${task.id}, or dispatch the rest (toli-dispatch skill)`,
    };
}

/**
 * Every buried finding among `tasks`, given their stale active tasks (src/records/stale.ts findStaleTasks, waits
 * included) and what is known of the owners: resume lines first, then re-homes and child-closed parents.
 */
export function buriedWork(tasks: Task[], stale: StaleTask[], seen: OwnerSeen, at: Date): Buried[] {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const resume: Buried[] = [];
    for (const task of tasks) {
        const held = resumeHeld(task, at);
        if (held !== null) resume.push(held);
    }
    for (const entry of stale) {
        const task = byId.get(entry.id);
        const answered = task === undefined ? null : resumeAnswered(task, entry, at);
        if (answered !== null) resume.push(answered);
    }
    const rehome: Buried[] = tasks.flatMap((task) =>
        task.status === "done" || task.status === "dropped"
            ? []
            : liveDelegations(task).flatMap((fid): Buried[] => {
                  const state = task.delegates?.[fid];
                  const machine = splitFleetId(fid).machine;
                  if (machine === null || state?.status === "done") return [];
                  const gone = ownerGone(machine, state, seen, at);
                  if (gone === null) return [];
                  return [
                      {
                          kind: "rehome",
                          ids: [task.id],
                          line: `re-home: ${task.id} (${task.project}) is delegated to ${fid}, but ${gone}`,
                          command: rehomeCommand(fid),
                      },
                  ];
              }),
    );
    const closed = tasks.flatMap((task) => childClosed(task) ?? []);
    return [...resume, ...rehome, ...closed];
}

/**
 * One line counting the orphans among `stale` whose own stale line is not shown (`shown`: the ids listed above it), or
 * null when there are none: a task already shown as stale is never listed again as an orphan.
 */
export function orphansLine(stale: StaleTask[], shown: Set<string>): Buried | null {
    const ids = stale.filter((entry) => orphaned(entry) && !shown.has(entry.id)).map((entry) => entry.id);
    if (ids.length === 0) return null;
    return {
        kind: "orphans",
        ids,
        line: `${ids.length} more orphan${ids.length === 1 ? "" : "s"} (${ids.join(", ")}): active, the last run ended and nothing updated the task since`,
        command:
            "bin/toli fleet check lists each one's stale line and how to re-dispatch it; or close it with proof (bin/toli task done --report/--commit) or drop it",
    };
}

/** The ids a resume, re-home or child-closed line already names: their generic stale lines are left out. */
export function namedByBuried(buried: Buried[]): Set<string> {
    return new Set(buried.flatMap((entry) => entry.ids));
}
