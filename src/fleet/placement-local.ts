// This machine's side of the placement checks (src/fleet/placement.ts): what it publishes with its queue in
// `resources --json` (src/fleet/queue.ts localQueue).
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { loadMachine } from "../core/config.ts";
import { isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { checkoutHolder } from "../projects/catch-up-hold.ts";
import { loadProjects } from "../projects/projects.ts";
import { delegatedAway } from "../records/agents.ts";
import type { Task } from "../records/backlog.ts";
import { briefPath } from "../records/stale.ts";
import { type BusyClone, briefHash, OPEN_STATUSES, type OpenWork, type Placement, ticketKey } from "./placement.ts";
import { capacityFor, diskEmergencyGB, diskKeepFloor, measureVolume } from "./resources.ts";

/** The brief saved for `task` (data/projects/<p>/briefs/T<n>.md), or null when it has none that reads. */
function briefOf(task: Task): string | null {
    const path = briefPath(task.project, task.id);
    if (path === null) return null;
    try {
        return readFileSync(join(paths.root(), path), "utf8");
    } catch {
        return null;
    }
}

/**
 * This machine's open tasks, with each one's ticket key and brief hash. A task delegated away is left out: the
 * machine it went to publishes it.
 */
function openWork(tasks: Task[]): OpenWork[] {
    return tasks.flatMap((task): OpenWork[] => {
        const status = OPEN_STATUSES.find((open) => open === task.status);
        if (status === undefined || delegatedAway(task)) return [];
        const brief = briefOf(task);
        const ticket = ticketKey(task.title, brief ?? "");
        const by = task.delegatedBy;
        return [
            {
                task: task.id,
                project: task.project,
                status,
                shape: task.shape,
                ...(task.verify === true ? { verify: true as const } : {}),
                ...(ticket === null ? {} : { ticket }),
                ...(brief === null ? {} : { briefHash: briefHash(brief) }),
                ...(by === undefined ? {} : { from: by.task === undefined ? by.machine : `${by.machine}/${by.task}` }),
                ...(by?.key === undefined ? {} : { key: by.key }),
            },
        ];
    });
}

/**
 * The clones of this machine's branch-per-task projects that a live jawan holds (checkoutHolder): switching one to a
 * new task's branch is refused until that work lands (src/projects/workspace.ts). Same-branch jawans share their clone
 * and worktree-per-task ones get their own, so neither is ever busy.
 */
function busyClones(): BusyClone[] {
    return loadProjects().flatMap((project): BusyClone[] => {
        if (project.workspace !== "branch-per-task") return [];
        const dir = paths.projectDir(project.name);
        if (!isGitRepo(dir)) return [];
        const holder = checkoutHolder(dir);
        return holder === null ? [] : [{ project: project.name, holder }];
    });
}

/** This machine's placement fields, from its backlog's `tasks`; no disk emergency level when `df` could not be read. */
export function localPlacement(tasks: Task[]): Placement {
    const capacity = capacityFor(loadMachine(), Math.max(1, cpus().length));
    const volume = measureVolume(paths.root());
    const emergency =
        typeof volume === "string"
            ? null
            : diskEmergencyGB(diskKeepFloor(capacity.diskKeepGB, volume.totalGB).floorGB, volume.totalGB);
    return {
        minMemAvailableMB: capacity.minMemAvailableMB,
        ...(emergency === null ? {} : { diskEmergencyGB: emergency }),
        busyClones: busyClones(),
        openWork: openWork(tasks),
    };
}
