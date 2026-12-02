// `bin/toli project list`: the registered projects, their delivery and the overrides set on them.
import { Args } from "../core/args.ts";
import { isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { out, printJson } from "../core/util.ts";
import { brokenLink } from "./link.ts";
import { loadProjects, type Project } from "./projects.ts";
import { standingText } from "./strategy.ts";

/**
 * `branch=`, `base-branch=`, `task-branch=`, `release-branches=`, `forge=`, `forge-host=`, `standing=`, `live-stack=`,
 * `pause-during-builds=`, `stop-during-builds=`, `role=`, `release-priority=`, `slot-at-heavy-step=`, `hook-timeout=`,
 * `build-memory=`, `check=`, `catch-up=`, `catch-up-checks=`, `catch-up-push=`, `catch-up-trailer=`,
 * `integration-branch=`, `rail=`, `pr-only=` labels for the fields set. A container set both ways is listed as stopped
 * only, as builds treat it.
 */
export function overrideLabels(project: Project): string[] {
    const stop = project.duringBuilds?.stop ?? [];
    const pause = (project.duringBuilds?.pause ?? []).filter((name) => !stop.includes(name));
    return [
        ...(project.branch ? [`branch=${project.branch}`] : []),
        ...(project.baseBranch ? [`base-branch=${project.baseBranch}`] : []),
        ...(project.taskBranch ? [`task-branch=${project.taskBranch}`] : []),
        ...(project.releaseBranches ? [`release-branches=${project.releaseBranches.join(",")}`] : []),
        ...(project.forge ? [`forge=${project.forge}`] : []),
        ...(project.forgeHost ? [`forge-host=${project.forgeHost}`] : []),
        ...(project.standing ? [`standing=${standingText(project.standing)}`] : []),
        ...(project.liveStack ? ["live-stack=yes"] : []),
        ...(pause.length > 0 ? [`pause-during-builds=${pause.join(",")}`] : []),
        ...(stop.length > 0 ? [`stop-during-builds=${stop.join(",")}`] : []),
        ...(project.role ? [`role=${project.role}`] : []),
        ...(project.releasePriority ? ["release-priority=yes"] : []),
        ...(project.slotAtHeavyStep ? ["slot-at-heavy-step=yes"] : []),
        ...(project.hookTimeoutSeconds === undefined
            ? []
            : [`hook-timeout=${project.hookTimeoutSeconds === "none" ? "none" : `${project.hookTimeoutSeconds}s`}`]),
        ...(project.buildMemoryMB === undefined ? [] : [`build-memory=${project.buildMemoryMB}MB`]),
        ...(project.check ? [`check=${JSON.stringify(project.check)}`] : []),
        ...(project.catchUp === undefined ? [] : [`catch-up=${project.catchUp ? "yes" : "no"}`]),
        ...(project.catchUpChecks ? [`catch-up-checks=${JSON.stringify(project.catchUpChecks)}`] : []),
        ...(project.catchUpPush === false ? ["catch-up-push=no"] : []),
        ...(project.catchUpTrailer ? [`catch-up-trailer=${JSON.stringify(project.catchUpTrailer)}`] : []),
        ...(project.landing ? [`integration-branch=${project.landing.branch}`] : []),
        ...(project.landing?.rail ? [`rail=${project.landing.rail}`] : []),
        ...(project.landing?.prOnly ? ["pr-only=yes"] : []),
    ];
}

export function projectListCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(0);
    const projects = loadProjects();
    if (args.bool("json")) {
        printJson(
            projects.map((entry) => ({
                ...entry,
                branch: entry.branch ?? null,
                baseBranch: entry.baseBranch ?? null,
                taskBranch: entry.taskBranch ?? null,
                releaseBranches: entry.releaseBranches ?? null,
                standing: entry.standing ?? { push: false, pr: false },
                liveStack: entry.liveStack === true,
                duringBuilds: entry.duringBuilds ?? { pause: [], stop: [] },
                releasePriority: entry.releasePriority === true,
                slotAtHeavyStep: entry.slotAtHeavyStep === true,
                hookTimeoutSeconds: entry.hookTimeoutSeconds ?? null,
                buildMemoryMB: entry.buildMemoryMB ?? null,
                check: entry.check ?? null,
                catchUp: entry.catchUp ?? null,
                catchUpChecks: entry.catchUpChecks ?? null,
                catchUpPush: entry.catchUpPush !== false,
                catchUpTrailer: entry.catchUpTrailer ?? null,
                landing: entry.landing ?? null,
                path: paths.projectDir(entry.name),
                cloned: isGitRepo(paths.projectDir(entry.name)),
                linkedTo: entry.linkedTo ?? null,
                brokenLink: brokenLink(entry),
            })),
        );
        return;
    }
    if (projects.length === 0) {
        out("no projects");
        return;
    }
    for (const entry of projects) {
        const clone = brokenLink(entry)
            ? "broken link"
            : entry.linkedTo
              ? `linked -> ${entry.linkedTo}`
              : isGitRepo(paths.projectDir(entry.name))
                ? "cloned"
                : "not cloned";
        out(
            [
                entry.name,
                `mode=${entry.mode}`,
                `workspace=${entry.workspace}`,
                ...overrideLabels(entry),
                clone,
                entry.url,
            ].join("\t"),
        );
    }
}
