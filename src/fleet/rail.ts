// `bin/toli lead rail on|off [--project <p>]...`: this machine is a release rail (docs/fleet.md "Release rails"): it
// cuts and ships releases and takes no builds or verifies, for every project or only the listed ones. The mark is
// `lead.rail` in config/machine.json (true, or the project names); with every project this machine is the landing rail
// of (`project set <p> --rail <this machine>`) it travels in `resources --json` (`queue.rail`), so `pick`, `fleet
// queues`' suggestion, the landing guard's verifier choice and the other leads' balancing offers pass this machine
// over for ship work of those projects (builds and verifies), and `bin/toli delegate` to it warns unless `--rail-ok`.
// Scout work, release work sent with `--rail-ok`, and talk still reach it. Each lead sets only its own machine's mark.
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine, machineSettings } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import {
    isJsonObject,
    out,
    printJson,
    readJson,
    requireName,
    ToliError,
    withLock,
    writeJsonAtomic,
} from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";

/** A release rail for every project (true) or for the listed projects. */
export type Rail = true | string[];

const USAGE = "usage: toli lead rail [on|off] [--project <p>]... [--json]";

/** `lead.rail`: null when this machine is no release rail (the default). */
export function railSetting(): Rail | null {
    const raw: unknown = machineSettings().lead?.rail;
    if (raw === undefined || raw === false) return null;
    if (raw === true) return true;
    if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string" && name !== ""))
        throw new ToliError("config/machine.json lead.rail must be true or a list of project names");
    return raw.length === 0 ? null : raw;
}

/**
 * The rail this machine publishes (`queue.rail`): its `lead rail` mark, widened by every project whose landing rail
 * (`project set <p> --rail`) it is, since the machine that lands a project's work is that project's release rail.
 */
export function publishedRail(): Rail | null {
    const mark = railSetting();
    if (mark === true || !hasMachine()) return mark;
    const self = loadMachine().name;
    const landing = loadProjects()
        .filter((project) => project.landing?.rail === self)
        .map((project) => project.name);
    const names = [...new Set([...(mark ?? []), ...landing])].sort();
    return names.length === 0 ? null : names;
}

/**
 * Whether `rail` keeps ship work (builds and verifies) of `project` off its machine. A rail for some projects covers
 * only those, so work of no named project (undefined) passes it.
 */
export function railCovers(rail: Rail | null | undefined, project: string | undefined): boolean {
    if (rail === null || rail === undefined) return false;
    return rail === true || (project !== undefined && rail.includes(project));
}

/** `release rail`, or `release rail for <p>, <q>`. */
export function railText(rail: Rail): string {
    return rail === true ? "release rail" : `release rail for ${rail.join(", ")}`;
}

/** Why a rail gets no ship work of `project` (pick's reason, delegate's warning). */
export function railReason(rail: Rail, project: string | undefined): string {
    if (rail === true || project === undefined) return "release rail: it takes no builds or verifies";
    return `release rail for ${project}: it takes no builds or verifies of ${project}`;
}

function statusText(rail: Rail | null): string {
    return rail === null ? "not a release rail: this machine takes builds and verifies" : railText(rail);
}

/**
 * Change config/machine.json `lead.rail` (the rest of the file is kept as it is) to what `change` returns for the
 * current mark: null ends it, a list is kept sorted. Returns the new mark.
 */
function updateRail<R extends Rail | null>(change: (rail: Rail | null) => R): R {
    return withLock(paths.lock("machine"), () => {
        const machine = readJson<Record<string, unknown>>(paths.machine(), {});
        const lead = isJsonObject(machine.lead) ? machine.lead : {};
        const rail = change(railSetting());
        if (Array.isArray(rail)) rail.sort();
        if (rail === null) delete lead.rail;
        else lead.rail = rail;
        machine.lead = lead;
        writeJsonAtomic(paths.machine(), machine);
        return rail;
    });
}

/**
 * `lead rail [--json]` shows the mark; `lead rail on` makes this machine a rail for every project, `on --project <p>`
 * (repeatable) for those projects too; `lead rail off` ends it, `off --project <p>` drops those projects.
 */
export function railCommand(argv: string[]): void {
    const args = new Args(argv, { values: ["project"], booleans: ["json"] });
    args.maxPositional(1);
    const action = args.positional[0];
    const projects = args.all("project").map((name) => requireName("project", name));
    if (action === undefined) {
        if (projects.length > 0) throw new ToliError(USAGE);
        const rail = railSetting();
        if (args.bool("json")) printJson(rail);
        else out(statusText(rail));
        return;
    }
    if (action === "on") {
        const rail = updateRail<Rail>((current) =>
            projects.length === 0 || current === true ? true : [...new Set([...(current ?? []), ...projects])],
        );
        const of = rail === true ? "" : ` of ${rail.join(", ")}`;
        out(
            `${railText(rail)}; pick, fleet queues and the other leads' offers give this machine no builds or verifies${of}`,
        );
        return;
    }
    if (action === "off") {
        const rail = updateRail((current) => {
            if (projects.length === 0 || current === null) return null;
            if (current === true)
                throw new ToliError("this machine is a release rail for every project: bin/toli lead rail off ends it");
            const left = current.filter((name) => !projects.includes(name));
            return left.length === 0 ? null : left;
        });
        out(statusText(rail));
        return;
    }
    throw new ToliError(USAGE);
}
