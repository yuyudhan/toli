// `bin/toli project set`: record the user's delivery, base branch, forge, workspace strategy, task-branch pattern,
// release-branch patterns, standing-grant, live-stack, role, release-priority, slot-at-heavy-step, commit-hook
// time-limit, build memory, build check, release catch-up, landing (integration branch, rail, PR only) answers and the
// dev-stack containers heavy builds pause or stop.
import { Args } from "../core/args.ts";
import { addressName } from "../core/persona.ts";
import { now, out, ToliError, withLock } from "../core/util.ts";
import { parseReleaseBranches } from "./commit-branch.ts";
import { parseHookTimeout } from "./commit-hooks.ts";
import { overrideLabels } from "./list.ts";
import { loadProjects, type Project, parseMode, updateProjects } from "./projects.ts";
import {
    parseBaseBranch,
    parseBranch,
    parseBuildMemory,
    parseCatchUp,
    parseCatchUpTrailer,
    parseCommand,
    parseContainers,
    parseForge,
    parseForgeHost,
    parseRole,
    parseYesNo,
} from "./set-flags.ts";
import { applyLanding, parseRail } from "./set-landing.ts";
import { switchClone } from "./set-switch.ts";
import { parseTaskBranchPattern, parseWorkspace, perTask, type Workspace } from "./strategy.ts";
import { workspaceLock } from "./workspace.ts";
import { liveUnder } from "./workspace-toggle.ts";

/**
 * Apply a strategy to one entry. The mode stays as it is: a per-task strategy lands each task branch through a PR/MR
 * under `pr` / `no-mistakes`, and under `commit` the branch is pushed for the machine that cuts releases to merge.
 * A switch from a per-task strategy to same-branch while live tasks still work in their per-task workspaces is
 * recorded as a toggle (T1904), refusing new prepares until it switches back or `keep` confirms it; returns the note
 * saying so, else null.
 */
function applyWorkspace(project: Project, workspace: Workspace, at: string, keep: boolean): string | null {
    const previous = project.workspace;
    project.workspace = workspace;
    project.workspaceSetAt = at;
    if (keep || workspace !== "same-branch") {
        delete project.workspaceToggle;
        return null;
    }
    const from = project.workspaceToggle?.from ?? previous;
    const live = perTask(from) ? liveUnder(project.name, from) : [];
    if (live.length === 0) {
        delete project.workspaceToggle;
        return null;
    }
    project.workspaceToggle ??= { from, at };
    const tasks = live.map((task) => `${task.id} (${task.status})`).join(", ");
    return (
        `note: ${tasks} still works in its ${from} workspace, so projects/${project.name} counts as toggled: ` +
        `workspace prepare refuses new tasks until it switches back to ${from}; to keep ${workspace} for them too ` +
        `(on ${addressName()}'s word): bin/toli project set ${project.name} --workspace ${workspace} --keep`
    );
}

/**
 * Run `fn` holding the workspace lock of each project in `names` (the lock `workspace prepare` takes), so a strategy
 * never changes while a task's workspace is being prepared from the old one.
 */
function underWorkspaceLocks<T>(names: string[], fn: () => T): T {
    const [first, ...rest] = names;
    return first === undefined ? fn() : withLock(workspaceLock(first), () => underWorkspaceLocks(rest, fn));
}

function setAll(args: Args): void {
    const value = args.str("workspace");
    if (args.positional.length > 0) throw new ToliError("project set takes a name or --all, not both");
    if (value === undefined) throw new ToliError("project set --all needs --workspace <strategy>");
    const others = [
        "mode",
        "branch",
        "base-branch",
        "task-branch",
        "release-branches",
        "forge",
        "forge-host",
        "standing-push",
        "standing-pr",
        "live-stack",
        "role",
        "release-priority",
        "slot-at-heavy-step",
        "hook-timeout",
        "build-memory",
        "check",
        "catch-up",
        "catch-up-checks",
        "catch-up-push",
        "catch-up-trailer",
        "integration-branch",
        "rail",
        "pr-only",
    ].filter((flag) => args.str(flag) !== undefined);
    if (others.length > 0)
        throw new ToliError(`project set --all sets only --workspace; set --${others.join(", --")} per project`);
    const workspace = parseWorkspace(value);
    const at = now().toISOString();
    const notes = underWorkspaceLocks(
        loadProjects().map((project) => project.name),
        () =>
            updateProjects((projects) =>
                projects.flatMap((project) => applyWorkspace(project, workspace, at, args.bool("keep")) ?? []),
            ),
    );
    const total = loadProjects().length;
    out(`${total} project${total === 1 ? "" : "s"}: workspace=${workspace}`);
    for (const note of notes) out(note);
}

export function projectSetCommand(argv: string[]): void {
    const args = new Args(argv, {
        booleans: ["all", "keep"],
        values: [
            "mode",
            "branch",
            "base-branch",
            "task-branch",
            "release-branches",
            "forge",
            "forge-host",
            "workspace",
            "standing-push",
            "standing-pr",
            "live-stack",
            "role",
            "release-priority",
            "slot-at-heavy-step",
            "hook-timeout",
            "build-memory",
            "check",
            "catch-up",
            "catch-up-checks",
            "catch-up-push",
            "catch-up-trailer",
            "pause-during-builds",
            "stop-during-builds",
            "integration-branch",
            "rail",
            "pr-only",
        ],
    });
    args.maxPositional(1);
    if (args.bool("all")) {
        setAll(args);
        return;
    }
    const name = args.pos(0, "name");
    const mode = parseMode(args.str("mode"));
    const branch = parseBranch(args.str("branch"));
    const base = parseBaseBranch(args.str("base-branch"));
    const taskBranch = parseTaskBranchPattern(args.str("task-branch"));
    const releaseBranches = parseReleaseBranches(args.str("release-branches"));
    const forge = parseForge(args.str("forge"));
    const forgeHost = parseForgeHost(args.str("forge-host"));
    const workspaceValue = args.str("workspace");
    const workspace = workspaceValue === undefined ? undefined : parseWorkspace(workspaceValue);
    const standingPush = parseYesNo(args.str("standing-push"), "--standing-push");
    const standingPr = parseYesNo(args.str("standing-pr"), "--standing-pr");
    const liveStack = parseYesNo(args.str("live-stack"), "--live-stack");
    const role = parseRole(args.str("role"));
    const releasePriority = parseYesNo(args.str("release-priority"), "--release-priority");
    const slotAtHeavyStep = parseYesNo(args.str("slot-at-heavy-step"), "--slot-at-heavy-step");
    const hookTimeout = parseHookTimeout(args.str("hook-timeout"));
    const buildMemory = parseBuildMemory(args.str("build-memory"));
    const check = parseCommand(args.str("check"), "--check");
    const catchUp = parseCatchUp(args.str("catch-up"));
    const catchUpChecks = parseCommand(args.str("catch-up-checks"), "--catch-up-checks");
    const catchUpPush = parseYesNo(args.str("catch-up-push"), "--catch-up-push");
    const catchUpTrailer = parseCatchUpTrailer(args.str("catch-up-trailer"));
    const pauseDuringBuilds = parseContainers(args.str("pause-during-builds"), "--pause-during-builds");
    const stopDuringBuilds = parseContainers(args.str("stop-during-builds"), "--stop-during-builds");
    const integration = parseBranch(args.str("integration-branch"), "--integration-branch");
    const rail = parseRail(args.str("rail"));
    const prOnly = parseYesNo(args.str("pr-only"), "--pr-only");
    if (args.bool("keep") && workspace === undefined)
        throw new ToliError("--keep goes with --workspace: it keeps a switch to same-branch for new tasks too");
    if (
        [
            mode,
            branch,
            base,
            taskBranch,
            releaseBranches,
            forge,
            forgeHost,
            workspace,
            standingPush,
            standingPr,
            liveStack,
            role,
            releasePriority,
            slotAtHeavyStep,
            hookTimeout,
            buildMemory,
            check,
            catchUp,
            catchUpChecks,
            catchUpPush,
            catchUpTrailer,
            pauseDuringBuilds,
            stopDuringBuilds,
            integration,
            rail,
            prOnly,
        ].every((value) => value === undefined)
    )
        throw new ToliError(
            "nothing to set: pass --mode <m>, --branch <b>|none, --base-branch <b>|none, --task-branch <pattern>|none, " +
                "--release-branches <glob>[,<glob>...]|none, --forge <f>|none, " +
                "--forge-host <h>|none, --workspace <s>, --standing-push yes|no, --standing-pr yes|no, " +
                "--live-stack yes|no, --role full|verify-only, --release-priority yes|no, " +
                "--slot-at-heavy-step yes|no, --pause-during-builds <names>|none, --stop-during-builds <names>|none, " +
                "--hook-timeout <seconds>|none|default, --build-memory <MB>|none, --check <command>|none or " +
                "--catch-up yes|no|default, --catch-up-checks <command>|none, " +
                "--catch-up-push yes|no, --catch-up-trailer '<Key>: <text>'|none, --integration-branch <b>|none, " +
                "--rail <machine>|none, --pr-only yes|no (or --all --workspace <s>)",
        );
    const at = now().toISOString();
    const { updated, note } = underWorkspaceLocks(workspace === undefined ? [] : [name], () =>
        updateProjects((projects) => {
            const project = projects.find((entry) => entry.name === name);
            if (!project) throw new ToliError(`unknown project "${name}"`);
            if (mode !== undefined) project.mode = mode;
            if (branch === null) delete project.branch;
            else if (branch !== undefined) project.branch = branch;
            if (mode !== undefined || branch !== undefined) project.deliverySetAt = at;
            if (base === null) delete project.baseBranch;
            else if (base !== undefined) project.baseBranch = base;
            if (taskBranch === null) delete project.taskBranch;
            else if (taskBranch !== undefined) project.taskBranch = taskBranch;
            if (releaseBranches === null) delete project.releaseBranches;
            else if (releaseBranches !== undefined) project.releaseBranches = releaseBranches;
            if (forge === null) delete project.forge;
            else if (forge !== undefined) project.forge = forge;
            if (forgeHost === null) delete project.forgeHost;
            else if (forgeHost !== undefined) project.forgeHost = forgeHost;
            const note = workspace === undefined ? null : applyWorkspace(project, workspace, at, args.bool("keep"));
            if (standingPush !== undefined || standingPr !== undefined) {
                const standing = {
                    push: standingPush ?? project.standing?.push ?? false,
                    pr: standingPr ?? project.standing?.pr ?? false,
                };
                if (standing.pr && !standing.push)
                    throw new ToliError(
                        "a standing PR/MR grant needs a standing push grant too (the branch must be pushed to open one)",
                    );
                if (standing.push || standing.pr) project.standing = standing;
                else delete project.standing;
            }
            if (liveStack === true) project.liveStack = true;
            else if (liveStack === false) delete project.liveStack;
            if (pauseDuringBuilds !== undefined || stopDuringBuilds !== undefined) {
                const pause = pauseDuringBuilds ?? project.duringBuilds?.pause ?? [];
                const stop = stopDuringBuilds ?? project.duringBuilds?.stop ?? [];
                if (pause.length > 0 || stop.length > 0) project.duringBuilds = { pause, stop };
                else delete project.duringBuilds;
            }
            if (role === "verify-only") project.role = role;
            else if (role === "full") delete project.role;
            if (releasePriority === true) project.releasePriority = true;
            else if (releasePriority === false) delete project.releasePriority;
            if (slotAtHeavyStep === true) project.slotAtHeavyStep = true;
            else if (slotAtHeavyStep === false) delete project.slotAtHeavyStep;
            if (hookTimeout === null) delete project.hookTimeoutSeconds;
            else if (hookTimeout !== undefined) project.hookTimeoutSeconds = hookTimeout;
            if (buildMemory === null) delete project.buildMemoryMB;
            else if (buildMemory !== undefined) project.buildMemoryMB = buildMemory;
            if (check === null) delete project.check;
            else if (check !== undefined) project.check = check;
            if (catchUp === null) delete project.catchUp;
            else if (catchUp !== undefined) project.catchUp = catchUp;
            if (catchUpChecks === null) delete project.catchUpChecks;
            else if (catchUpChecks !== undefined) project.catchUpChecks = catchUpChecks;
            if (catchUpPush === false) project.catchUpPush = false;
            else if (catchUpPush === true) delete project.catchUpPush;
            if (catchUpTrailer === null) delete project.catchUpTrailer;
            else if (catchUpTrailer !== undefined) project.catchUpTrailer = catchUpTrailer;
            applyLanding(project, { integration, rail, prOnly });
            return { updated: { ...project }, note };
        }),
    );
    out(
        [`${updated.name}: mode=${updated.mode}`, `workspace=${updated.workspace}`, ...overrideLabels(updated)].join(
            " ",
        ),
    );
    if (note !== null) out(note);
    if (pauseDuringBuilds !== undefined || stopDuringBuilds !== undefined) {
        const listed = (names: string[]) => (names.length === 0 ? "nothing" : names.join(", "));
        const stop = updated.duringBuilds?.stop ?? [];
        const pause = (updated.duringBuilds?.pause ?? []).filter((container) => !stop.includes(container));
        out(`${updated.name}: pause during builds ${listed(pause)}; stop during builds ${listed(stop)}`);
    }
    const switched = typeof branch === "string" ? switchClone(name, branch) : null;
    if (switched !== null) out(switched);
}
