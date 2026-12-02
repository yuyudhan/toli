import { existsSync, readFileSync } from "node:fs";
import { Args } from "../core/args.ts";
import { out, printJson, ToliError } from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";
import type { Shape } from "../records/backlog.ts";
import { parseShape } from "../records/task-shape.ts";
import { DEFAULT_PROJECT } from "./delegation-receive.ts";
import { fleetStatus } from "./fleet-probe.ts";
import { fullText } from "./full.ts";
import { outsideBuildText } from "./outside-builds.ts";
import {
    briefHash,
    buildMemoryReason,
    busyCloneReason,
    duplicateOf,
    duplicateText,
    fleetLedgers,
    ledgeredOf,
    ledgeredText,
    type Placing,
    placingKeys,
    thresholdReason,
    ticketKey,
} from "./placement.ts";
import { perSlot, queueText, slotText } from "./queue.ts";
import { railCovers, railReason } from "./rail.ts";
import type { FleetEntry, Resources } from "./resources.ts";

/**
 * One snapshot's figures, as `availabilityLine` lists them. Jawans show in the digest's unit (`slotText`: spawn runs
 * and native subagents against `capacity.maxRuns`); the run-record count only for a machine too old to report a queue.
 * Scheduled-job runs show as jobs: they take no jawan slot.
 */
function resourcesText(r: Resources): string {
    return [
        queueText(r.queue),
        ...(r.queue === null ? [] : [slotText(r.queue, r.maxRuns)]),
        `load ${r.load1}/${r.cpus} cpus`,
        `mem ${r.memAvailableMB}/${r.memTotalMB} MB free`,
        `disk ${r.diskFreeGB} GB free`,
        ...(r.queue === null ? [`runs ${r.activeRuns}/${r.maxRuns}`] : []),
        ...(r.activeJobs === undefined || r.activeJobs === 0 ? [] : [`jobs ${r.activeJobs}`]),
        ...(r.buildSlots === undefined ? [] : [`builds ${r.buildSlotsBusy ?? 0}/${r.buildSlots}`]),
        ...(r.buildsOutsideSlots ?? []).map((build) => `build outside the slots: ${outsideBuildText(build)}`),
        `projects ${r.projects.length === 0 ? "none" : r.projects.join(",")}`,
        ...(r.verifyOnly === undefined || r.verifyOnly.length === 0 ? [] : [`verify-only ${r.verifyOnly.join(",")}`]),
    ].join(", ");
}

/** Line shown by `resources`, `fleet status`, `digest --fleet` and doctor; an unreachable machine's last snapshot is stale. */
export function availabilityLine(entry: FleetEntry): string {
    const name = `${entry.machine}${entry.local ? " (this machine)" : ""}`;
    const state = entry.available ? "available" : `unavailable: ${entry.reasons.join("; ")}`;
    if (entry.resources) return `${name}: ${state} (${resourcesText(entry.resources)})`;
    if (entry.lastSeen)
        return `${name}: ${state} (stale, last seen ${entry.lastSeen.at}: ${resourcesText(entry.lastSeen)})`;
    return `${name}: ${state}`;
}

/**
 * A machine that may take the work; `depth` is its queue depth and `load` that depth per jawan slot (what ranks it),
 * both null when its toli is too old to report a queue.
 */
export type Candidate = {
    machine: string;
    local: boolean;
    hasClone: boolean;
    depth: number | null;
    load: number | null;
};

export type Rejection = { machine: string; reasons: string[] };

export type PickResult = {
    machine: string | null;
    local: boolean;
    depth: number | null;
    candidates: Candidate[];
    rejected: Rejection[];
};

/**
 * What one unit of work needs from a machine: its project (and whether its git URL is known here), its shape, whether
 * it is verify work (`delegate --verify`), which a machine verify-only for the project takes, and the MB one build of
 * the project needs (`project set --build-memory`; absent: none declared, or left out by `pick --force`).
 */
export type Work = { name: string; urlKnown: boolean; shape?: Shape; verify?: boolean; buildMemoryMB?: number };

/** Why a machine that marked `project` verify-only gets no ship work for it (pick, delegate, the balancing offers). */
export function verifyOnlyText(project: string): string {
    return `verify-only for ${project}: it takes no ship work for it`;
}

/** Whether `resources` says its machine takes no ship work for `project` (`project set <p> --role verify-only`). */
export function refusesShip(resources: Resources, project: string): boolean {
    return resources.verifyOnly?.includes(project) === true;
}

/** Why a machine that declined `project` (`lead decline`) gets no work of it (pick, the balancing offers). */
export function declinesText(project: string): string {
    return `declines ${project}: it takes no work of ${project}`;
}

/** Whether `resources` says its machine takes no work of `project` at all (`bin/toli lead decline <p>` there). */
export function declines(resources: Resources, project: string): boolean {
    return resources.queue?.declines?.includes(project) === true;
}

/**
 * Why `resources`' machine gets no new work (of `project`, when given), or null when it takes it; the first reason
 * that applies, in this order: its lead said it is full (`lead full`); with a project, it declined it (`lead
 * decline`, whatever the shape); for ship work (builds and verifies) it is a release rail (`lead rail`) for every
 * project or the project; with a project, it marked it verify-only (ship work that is not verify work), it has no
 * clone and the project's URL is not known here, or a live jawan holds its branch-per-task clone, or its RAM less its
 * memory floor cannot fit one build of the project (`buildMemoryMB`); then its free memory under its own floor or free
 * disk under its own emergency level (src/fleet/placement.ts). `pick` and
 * `delegate` both ask; `delegate` passes `rail: false` because it sends to a rail with a warning, never a refusal.
 */
export function refusalOf(resources: Resources, project?: Work, checks: { rail?: boolean } = {}): string | null {
    const full = resources.queue?.full;
    if (full !== undefined) return fullText(full);
    if (project !== undefined && declines(resources, project.name)) return declinesText(project.name);
    const rail = resources.queue?.rail;
    if (
        checks.rail !== false &&
        (project?.shape ?? "ship") === "ship" &&
        rail !== undefined &&
        railCovers(rail, project?.name)
    )
        return railReason(rail, project?.name);
    if (project !== undefined) {
        if ((project.shape ?? "ship") === "ship" && project.verify !== true && refusesShip(resources, project.name))
            return verifyOnlyText(project.name);
        if (!resources.projects.includes(project.name) && !project.urlKnown)
            return `no clone of ${project.name}, and its git URL is not registered here`;
        const busy = busyCloneReason(resources, project.name);
        if (busy !== null) return busy;
        if (project.buildMemoryMB !== undefined) {
            const memory = buildMemoryReason(resources, project.name, project.buildMemoryMB);
            if (memory !== null) return memory;
        }
    }
    return thresholdReason(resources);
}

/**
 * Rank machines for one unit of work by queue depth per jawan slot (queued tasks + running and waiting jawans, over
 * `capacity.maxRuns`), lightest first; on equal load a machine with the project's clone wins, then this machine, then
 * name order. A machine whose toli reports no queue ranks after every known queue. Load and `available` never pass a
 * machine over: a machine busy with builds but with an empty queue gets work first. Rejected: an unreachable machine,
 * and one `refusalOf` refuses (which includes a release rail, for ship work).
 */
export function rankMachines(entries: FleetEntry[], project?: Work): PickResult {
    const candidates: Candidate[] = [];
    const rejected: Rejection[] = [];
    for (const entry of entries) {
        if (!entry.resources) {
            rejected.push({
                machine: entry.machine,
                reasons: entry.reasons.length > 0 ? entry.reasons : ["unreachable"],
            });
            continue;
        }
        const refusal = refusalOf(entry.resources, project);
        if (refusal !== null) {
            rejected.push({ machine: entry.machine, reasons: [refusal] });
            continue;
        }
        const hasClone = project !== undefined && entry.resources.projects.includes(project.name);
        const depth = entry.resources.queue?.depth ?? null;
        candidates.push({
            machine: entry.machine,
            local: entry.local,
            hasClone,
            depth,
            load: depth === null ? null : perSlot(depth, entry.resources.maxRuns),
        });
    }
    candidates.sort((a, b) => {
        if (a.load !== b.load) {
            if (a.load === null) return 1;
            if (b.load === null) return -1;
            return a.load - b.load;
        }
        if (a.depth !== b.depth) return (a.depth ?? 0) - (b.depth ?? 0);
        if (a.hasClone !== b.hasClone) return a.hasClone ? -1 : 1;
        if (a.local !== b.local) return a.local ? -1 : 1;
        return a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0;
    });
    const winner = candidates[0];
    return {
        machine: winner?.machine ?? null,
        local: winner?.local ?? false,
        depth: winner?.depth ?? null,
        candidates,
        rejected,
    };
}

/**
 * The Work of project `name`, its URL and build memory need looked up in this machine's registry (`pick`,
 * `delegate`).
 */
export function workOf(name: string, shape: Shape, verify: boolean): Work {
    const known = loadProjects().find((entry) => entry.name === name);
    const need = known?.buildMemoryMB;
    return {
        name,
        urlKnown: Boolean(known?.url),
        shape,
        verify,
        ...(need === undefined ? {} : { buildMemoryMB: need }),
    };
}

/**
 * Pick across the live fleet; `projectName` is checked against this machine's registry for a clonable URL, and
 * `shape` (ship by default) and `verify` against each machine's verify-only projects.
 */
export async function pickMachine(
    projectName: string | undefined,
    shape: Shape = "ship",
    verify = false,
): Promise<PickResult> {
    return rankMachines(
        await fleetStatus(),
        projectName === undefined ? undefined : workOf(projectName, shape, verify),
    );
}

function noCandidateText(pick: PickResult): string {
    return [
        "no machine qualifies:",
        ...pick.rejected.map((entry) => `  ${entry.machine}: ${entry.reasons.join("; ")}`),
    ].join("\n");
}

/**
 * `pick [--project p] [--shape s] [--verify] [--title "<t>"] [--brief <file>] [--force] [--json]`: prints the chosen
 * machine; exit 2 with each machine's reasons when none qualifies. With a title or brief, work another machine already
 * has open (the same ticket key or brief, src/fleet/placement.ts) or a ticket a machine's release ledger holds
 * (src/fleet/ledger.ts) is not placed again: exit 2 naming that machine and task or ledger entry, unless `--force`.
 * `--force` also places the project's work on a machine that cannot fit its build memory need.
 */
export async function pickCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, {
        booleans: ["json", "verify", "force"],
        values: ["project", "shape", "title", "brief"],
    });
    args.maxPositional(0);
    const project = args.str("project");
    const verify = args.bool("verify");
    const shape = parseShape(args.str("shape"), "ship");
    if (verify && shape !== "ship") throw new ToliError("--verify is ship work's check: it goes with --shape ship");
    const title = args.str("title") ?? "";
    const briefFile = args.str("brief");
    if (briefFile !== undefined && !existsSync(briefFile)) throw new ToliError(`no brief at ${briefFile}`);
    const brief = briefFile === undefined ? null : readFileSync(briefFile, "utf8");
    const entries = await fleetStatus();
    const work = project === undefined ? undefined : workOf(project, shape, verify);
    if (work !== undefined && args.bool("force")) delete work.buildMemoryMB;
    const pick = rankMachines(entries, work);
    const placing: Placing = {
        project: project ?? DEFAULT_PROJECT,
        shape,
        verify,
        ticket: ticketKey(title, brief ?? ""),
        briefHash: brief === null ? null : briefHash(brief),
        self: entries.find((entry) => entry.local)?.machine ?? "",
    };
    const duplicate = args.bool("force") ? null : duplicateOf(entries, placing);
    if (duplicate !== null) {
        if (args.bool("json")) printJson({ ...pick, machine: null, local: false, duplicate });
        else out(`not placed: ${duplicateText(duplicate)}; --force picks a machine anyway`);
        return 2;
    }
    const ledgered = args.bool("force")
        ? null
        : ledgeredOf(fleetLedgers(entries), placingKeys(title, brief ?? ""), verify);
    if (ledgered !== null) {
        if (args.bool("json")) printJson({ ...pick, machine: null, local: false, ledgered });
        else out(`not placed: ${ledgeredText(ledgered)}; --force picks a machine anyway`);
        return 2;
    }
    if (args.bool("json")) printJson(pick);
    else out(pick.machine ?? noCandidateText(pick));
    return pick.machine === null ? 2 : 0;
}
