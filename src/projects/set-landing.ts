// `bin/toli project set --integration-branch/--rail/--pr-only`: the landing answers the fleet check's landing guard
// (src/fleet/landing.ts) reads from a project.
import { requireName, ToliError } from "../core/util.ts";
import type { Project } from "./projects.ts";

/** `--rail`: the machine that lands the project's work in its integration branch, or `none` (null) to clear it. */
export function parseRail(value: string | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === "none") return null;
    return requireName("--rail", value);
}

/** The parsed landing flags: undefined leaves a field as it is, null clears it. */
export type LandingFlags = {
    integration: string | null | undefined;
    rail: string | null | undefined;
    prOnly: boolean | undefined;
};

/** Apply the landing flags to one entry: `--integration-branch none` drops them all, `--rail`/`--pr-only` need a branch. */
export function applyLanding(project: Project, flags: LandingFlags): void {
    const { integration, rail, prOnly } = flags;
    if (integration === null) delete project.landing;
    else if (integration !== undefined) project.landing = { ...project.landing, branch: integration };
    if (rail === undefined && prOnly === undefined) return;
    const landing = project.landing;
    if (landing === undefined)
        throw new ToliError("--rail and --pr-only need the integration branch: pass --integration-branch <b>");
    if (rail === null) delete landing.rail;
    else if (rail !== undefined) landing.rail = rail;
    if (prOnly === true) landing.prOnly = true;
    else if (prOnly === false) delete landing.prOnly;
}
