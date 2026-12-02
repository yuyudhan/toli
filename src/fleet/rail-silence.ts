// A silent release rail (docs/fleet.md "Release rails"). A rail is a machine holding a project's release role in
// config: the project's landing rail (`bin/toli project set <p> --rail <machine>`) or a machine's own `lead rail` mark,
// as its last snapshot here carries it (`queue.rail`). One this coordinator has not heard from (no fleet probe
// snapshot, no outbox pull: src/records/buried.ts ownerSeen) for RAIL_SILENT_MS gets one inbox item per silence,
// posted by the tick: the tasks this machine delegated to it, each with its re-home command, and a stand-in, a machine
// heard from lately that has every project of the rail (another rail of them first, then an available one, then the
// least loaded). The item is posted once per silence: a rail heard from again and then silent again alerts anew.
import { relative } from "node:path";
import { hasMachine, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";
import { loadBacklog, type Task } from "../records/backlog.ts";
import { openDelegationsTo, ownerSeen, rehomeCommand } from "../records/buried.ts";
import { addInboxItem } from "../records/inbox.ts";
import { railCovers } from "./rail.ts";
import type { Resources } from "./resources.ts";

/** How long a rail may go unheard before the coordinator names its held tasks and a stand-in. */
export const RAIL_SILENT_MS = 30 * 60_000;

/** One task this machine delegated to a silent rail: the task and the fleet id it was delegated as. */
export type HeldTask = { id: string; project: string; title: string; fid: string };

export type SilentRail = {
    machine: string;
    /** The projects it is the rail of. */
    projects: string[];
    /** When it was last heard from (ms). */
    heardAt: number;
    held: HeldTask[];
    /** The machine to hand its release work to, or null when no machine heard from lately has its projects. */
    standIn: string | null;
};

/**
 * The rails this machine knows, each with the projects it holds the release role of: every project's landing rail in
 * `projects`, and every machine whose last snapshot in `seen` carries its own `lead rail` mark (for all projects: the
 * projects of that snapshot).
 */
export function knownRails(
    projects: readonly { name: string; landing?: { rail?: string } }[],
    seen: Readonly<Record<string, Resources>>,
): Map<string, string[]> {
    const rails = new Map<string, Set<string>>();
    const add = (machine: string, names: readonly string[]): void => {
        const held = rails.get(machine) ?? new Set<string>();
        for (const name of names) held.add(name);
        rails.set(machine, held);
    };
    for (const project of projects) if (project.landing?.rail !== undefined) add(project.landing.rail, [project.name]);
    for (const [machine, snapshot] of Object.entries(seen)) {
        const mark = snapshot.queue?.rail;
        if (mark !== undefined) add(machine, mark === true ? (snapshot.projects ?? []) : mark);
    }
    return new Map([...rails].map(([machine, names]) => [machine, [...names].sort()]));
}

/**
 * The stand-in for a silent rail of `projects`: a machine other than `rail`, heard from within RAIL_SILENT_MS of `at`,
 * whose last snapshot has every one of `projects`; another rail of them first, then an available machine, then the
 * least loaded per CPU, then by name. Null when none qualifies.
 */
function standInFor(
    rail: string,
    projects: readonly string[],
    seen: Readonly<Record<string, Resources>>,
    heard: ReadonlyMap<string, number>,
    at: number,
): string | null {
    const candidates = Object.entries(seen).filter(
        ([machine, snapshot]) =>
            machine !== rail &&
            at - (heard.get(machine) ?? Number.NEGATIVE_INFINITY) < RAIL_SILENT_MS &&
            projects.every((project) => (snapshot.projects ?? []).includes(project)),
    );
    const isRail = (snapshot: Resources): boolean =>
        projects.some((project) => railCovers(snapshot.queue?.rail, project));
    candidates.sort(
        ([nameA, a], [nameB, b]) =>
            Number(isRail(b)) - Number(isRail(a)) ||
            Number(b.available) - Number(a.available) ||
            a.load1 / Math.max(1, a.cpus) - b.load1 / Math.max(1, b.cpus) ||
            nameA.localeCompare(nameB),
    );
    return candidates[0]?.[0] ?? null;
}

/**
 * Every rail in `rails` last heard from at least RAIL_SILENT_MS before `at` (one never heard from is left out: nothing
 * says it went dark), with the open tasks of `tasks` delegated to it and its stand-in.
 */
export function silentRails(input: {
    rails: ReadonlyMap<string, string[]>;
    seen: Readonly<Record<string, Resources>>;
    heard: ReadonlyMap<string, number>;
    tasks: Task[];
    at: Date;
}): SilentRail[] {
    const at = input.at.getTime();
    return [...input.rails].flatMap(([machine, projects]): SilentRail[] => {
        const heardAt = input.heard.get(machine);
        if (heardAt === undefined || at - heardAt < RAIL_SILENT_MS) return [];
        const held = openDelegationsTo(input.tasks, machine).map(([task, fid]) => ({
            id: task.id,
            project: task.project,
            title: task.title,
            fid,
        }));
        const standIn = standInFor(machine, projects, input.seen, input.heard, at);
        return [{ machine, projects, heardAt, held, standIn }];
    });
}

/** The silence alerted for each rail: the last-heard time (ms) it was posted for. */
type Alerted = Record<string, number>;

function railTitle(rail: SilentRail, at: Date): string {
    const minutes = Math.round((at.getTime() - rail.heardAt) / 60_000);
    const silent = minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
    const held = `${rail.held.length} held task${rail.held.length === 1 ? "" : "s"}`;
    const standIn = rail.standIn === null ? "no stand-in heard from" : `stand-in ${rail.standIn}`;
    return `release rail ${rail.machine} silent ${silent} (${rail.projects.join(", ")}): ${held}, ${standIn}`;
}

function railBody(rail: SilentRail): string {
    const heard = new Date(rail.heardAt).toISOString();
    const lines = [
        `${rail.machine}, the release rail of ${rail.projects.join(", ")}, has not been heard from since ${heard} (no fleet probe answer, no outbox pull).`,
        "",
    ];
    if (rail.held.length === 0) lines.push("It holds no task delegated from here.");
    else {
        lines.push("Tasks it holds from here (each re-home queues the task again for another machine):");
        for (const task of rail.held)
            lines.push(
                `- ${task.id} (${task.project}) ${task.title}, delegated as ${task.fid}: ${rehomeCommand(task.fid)}`,
            );
    }
    lines.push(
        "",
        rail.standIn === null
            ? `Stand-in: none; no machine heard from in the last ${RAIL_SILENT_MS / 60_000} minutes has ${rail.projects.join(", ")}.`
            : `Stand-in: ${rail.standIn} has ${rail.projects.join(", ")} and was heard from lately; hand it the release work (\`bin/toli delegate ${rail.standIn} ... --rail-ok\`) until ${rail.machine} answers.`,
        "",
        "Posted once per silence; it alerts again if the rail answers and then goes silent again.",
    );
    return lines.join("\n");
}

/**
 * The coordinator tick's step: post one inbox item for each rail newly silent RAIL_SILENT_MS, and forget a rail heard
 * from again. Returns the line to log, or null when nothing was posted.
 */
export function alertSilentRails(at: Date = now()): string | null {
    if (!hasMachine()) return null;
    const machine = loadMachine();
    if (machine.role !== "coordinator") return null;
    const seen = readJson<Record<string, Resources>>(paths.fleetSeen(), {});
    const rails = knownRails(loadProjects(), seen);
    if (rails.size === 0) return null;
    const silent = silentRails({ rails, seen, heard: ownerSeen().heard, tasks: loadBacklog().tasks, at });
    const fresh = withLock(paths.lock("rail-silence"), () => {
        const alerted = readJson<Alerted>(paths.railSilence(), {});
        const due = silent.filter((rail) => alerted[rail.machine] !== rail.heardAt);
        const next: Alerted = Object.fromEntries(silent.map((rail) => [rail.machine, rail.heardAt]));
        if (due.length > 0 || Object.keys(alerted).length !== silent.length) writeJsonAtomic(paths.railSilence(), next);
        return due;
    });
    if (fresh.length === 0) return null;
    const posted = fresh.map((rail) => {
        const title = railTitle(rail, at);
        return `${title} (${relative(paths.root(), addInboxItem(machine.name, title, railBody(rail)))})`;
    });
    return `silent release rails: ${posted.join("; ")}`;
}
