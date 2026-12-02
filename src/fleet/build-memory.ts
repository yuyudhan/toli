// A project's build memory need (`bin/toli project set <p> --build-memory <MB>`, docs/projects.md "Build memory"):
// the MB one heavy build of the project needs at its peak, when that is more than a machine's `capacity.buildMemoryMax`
// (one compile unit whose rustc alone outgrows the cap). A slot of that project's build gets the larger of the two, as
// long as the machine can give it (its RAM less its own memory floor, `capacity.minMemAvailableMB`); otherwise the
// build is refused before it starts, never started and then killed at the cap. `pick` and `delegate` pass over a
// machine that cannot fit the need (src/fleet/placement.ts buildMemoryReason).
import { ToliError } from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";

/** A machine's side of a build's memory: its build cap (0: none), RAM and memory floor, all in MB. */
export type BuildMemoryBox = { capMB: number; totalMB: number; floorMB: number };

/** The project a build is of, and its declared need in MB (absent: none declared). */
export type BuildMemoryNeed = { project: string; needMB?: number | undefined };

/** The build memory need of registered project `project` (null: no project); null when it declares none. */
export function buildMemoryNeed(project: string | null): BuildMemoryNeed | null {
    if (project === null) return null;
    const needMB = loadProjects().find((entry) => entry.name === project)?.buildMemoryMB;
    return needMB === undefined ? null : { project, needMB };
}

/**
 * The memory cap of a heavy build's scope on machine `box` for a build of `need`'s project (null: no registered
 * project): the machine's cap, raised to the project's need when that is larger (no cap stays no cap). Throws when the
 * need is more than the machine can give one build, naming the need, the machine's RAM, floor and cap.
 */
export function slotMemoryMB(box: BuildMemoryBox, need: BuildMemoryNeed | null): number {
    const needMB = need?.needMB;
    if (need === null || needMB === undefined) return box.capMB;
    const affordable = box.totalMB - box.floorMB;
    if (needMB > affordable) {
        const cap = box.capMB === 0 ? "0 (none)" : `${box.capMB} MB`;
        throw new ToliError(
            `${need.project} needs ${needMB} MB for one build (bin/toli project set ${need.project} --build-memory ` +
                `${needMB}), more than this machine can give one: ${box.totalMB} MB of RAM less its ${box.floorMB} MB ` +
                `floor (capacity.minMemAvailableMB) leaves ${affordable} MB, and its build cap ` +
                `(capacity.buildMemoryMax) is ${cap}; build it on a machine with more memory ` +
                `(bin/toli pick --project ${need.project})`,
        );
    }
    return box.capMB === 0 ? 0 : Math.max(needMB, box.capMB);
}
