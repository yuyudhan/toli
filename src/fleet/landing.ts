// The landing guard in `bin/toli fleet check` (src/fleet/oversight.ts): work that is pushed, done, bundled or left in a
// clone must reach its project's integration branch, or be named every hour until it does. Each machine reports its
// own clones, worktrees, tasks and parked bundles and patches, and a project's rail machine the remote branches of
// its clone that match `oversight.landingBranches` and are not in the integration branch (src/fleet/landing-local.ts,
// with the landing heuristics of src/fleet/landing-git.ts); the checking machine joins them to the tasks that made
// and verified them here, then offers, verifies, asks for a PR or tells the owner once per tip sha
// (src/fleet/landing-act.ts). Read-only toward git remotes: it may fetch, never pushes, merges or deletes.
import { hasMachine, loadFleet, loadMachine, machineSettings } from "../core/config.ts";
import { git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { ToliError } from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";
import { fetchOrigin, integrationRef, type RemoteBranch, remoteBranches } from "./landing-git.ts";
import type { LandingPush, LandingTask, LocalLanding } from "./landing-local.ts";

export const DEFAULT_LANDING_BRANCHES = ["toli/*", "fix/*", "wf/*", "<project>/<machine>/*"];
/** A task id in a branch name (`toli/<machine>/T12-fix-login`). */
const BRANCH_TASK = /(?:^|\/)(T\d+)(?:\b|_)/;

/** The landing guard's settings from `oversight` in config/machine.json, with their defaults. */
export type LandingSettings = {
    graceHours: number;
    stuckHours: number;
    localOnlyHours: number;
    actionsPerRun: number;
    patterns: string[];
};

function positive(key: string, value: unknown, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
        throw new ToliError(`config/machine.json oversight.${key} must be a positive number`);
    return value;
}

export function landingSettings(): LandingSettings {
    const oversight = machineSettings().oversight ?? {};
    const patterns = oversight.landingBranches ?? DEFAULT_LANDING_BRANCHES;
    if (!Array.isArray(patterns) || !patterns.every((entry) => typeof entry === "string" && entry !== ""))
        throw new ToliError("config/machine.json oversight.landingBranches must be a list of branch patterns");
    return {
        graceHours: positive("landingGraceHours", oversight.landingGraceHours, 4),
        stuckHours: positive("landingStuckHours", oversight.landingStuckHours, 12),
        localOnlyHours: positive("localOnlyHours", oversight.localOnlyHours, 2),
        actionsPerRun: Math.floor(positive("landingActionsPerRun", oversight.landingActionsPerRun, 10)),
        patterns,
    };
}

/** The fleet machine a branch names in one of its segments, compared without case and punctuation, else null. */
export function branchOwner(branch: string, machines: readonly string[]): string | null {
    const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
    const byName = new Map(machines.map((machine) => [plain(machine), machine]));
    for (const segment of branch.split("/")) {
        const owner = byName.get(plain(segment));
        if (owner !== undefined) return owner;
    }
    return null;
}

/** Whether two shas, either abbreviated to at least 7 characters, name the same commit. */
export function sameSha(a: string, b: string): boolean {
    return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

/** What the guard does about a piece of work next, or did last. */
export type LandingStatus =
    | "grace"
    | "offer"
    | "offered"
    | "verify"
    | "verify-delegated"
    | "verify-returned"
    | "pr-needed"
    | "pr-asked"
    | "pr-open"
    | "no-rail"
    | "no-verifier"
    | "retired"
    | "waiting"
    | "held"
    | "missing";

/** A pushed branch (a) or a done task's commit (c) that is not in its integration branch. */
export type LandingItem = {
    project: string;
    /** `branch` for a remote branch, `task` for a done or dropped task's commit no branch here carries. */
    source: "branch" | "task";
    /** The branch, or `(no branch)` for a task commit on none. */
    ref: string;
    /** What the guard's records key the item by: `<project> <branch>`, or `<project> <machine>/<task>`. */
    key: string;
    sha: string;
    commits: number;
    /** When the work was pushed (its tip's commit time) or its task done, whichever is later. */
    since: string;
    owner: string | null;
    task: string | null;
    verified: { by: string; evidence: string } | null;
    retired: string | null;
    /** Why it is held on purpose: the held task's question, else its title (src/fleet/landing-handoff.ts heldBy). */
    held: string | null;
    status: LandingStatus;
    /** The machine the last action went to, and when. */
    to: string | null;
    actedAt: string | null;
};

/** Commits on one machine's local branch or worktree that no remote holds, past `oversight.localOnlyHours` or not. */
export type LocalItem = {
    machine: string;
    project: string;
    path: string;
    branch: string | null;
    sha: string;
    commits: number;
    oldestAt: string;
    dirty: number;
    flagged: boolean;
    toldAt: string | null;
    /** Handed to the project's rail (an open delegation of a task naming the tip): its fleet id there, and since when. */
    rail: { id: string; since: string } | null;
};

export type LandingReport = {
    /** True when this run only read: no fetch, talk, delegation or record written. */
    dryRun: boolean;
    items: LandingItem[];
    local: LocalItem[];
    files: { machine: string; project: string; path: string; kind: string; detail: string }[];
    dirty: { machine: string; project: string; path: string; files: number; changedAt: string; flagged: boolean }[];
    /** Machines whose own work could not be read, with what was last known on them. */
    blind: { machine: string; reason: string; knownAt: string | null; known: string[] }[];
    /** What this run did (or, dry, would do), one line each. */
    actions: string[];
    /** Each named line: stuck work, local-only commits and uncommitted files past their hours, open parked files, blind machines. */
    lines: string[];
    notes: string[];
};

/** A project's landing record: this machine's, else the first reporting machine's. */
export type LandingProject = { name: string; branch: string; rail: string | null; prOnly: boolean };

/** One machine's reported landing tasks, each with the machine. */
export type MachineTask = LandingTask & { machine: string };

function verifierOf(note: string, machine: string): string {
    return /^([\w.-]+)\/T\d+:/.exec(note)?.[1] ?? machine;
}

function mentionsWork(task: LandingTask, branch: string, sha: string): boolean {
    return task.refs.some((ref) => ref === branch || sameSha(ref, sha));
}

/** The task that made the work, the verify pass on record for it and the note that retired it, if any. */
export function matchTask(
    tasks: readonly MachineTask[],
    project: string,
    branch: string | null,
    sha: string,
    owner: string | null,
): Pick<LandingItem, "task" | "verified" | "retired"> & { made: MachineTask | null } {
    const own = tasks.filter((task) => task.project === project);
    const taskId = branch === null ? undefined : BRANCH_TASK.exec(branch)?.[1];
    const made =
        own.find(
            (task) =>
                (branch !== null && task.branch === branch) || (task.commit !== null && sameSha(task.commit, sha)),
        ) ??
        own.find((task) => taskId !== undefined && task.id === taskId && task.machine === owner) ??
        null;
    const about = (task: MachineTask): boolean => task === made || mentionsWork(task, branch ?? "", sha);
    const verifier = own.find((task) => task.verified !== null && about(task));
    const retirer = own.find((task) => task.retired !== null && about(task));
    return {
        made,
        task:
            made === null
                ? taskId !== undefined && owner !== null
                    ? `${owner}/${taskId}`
                    : null
                : `${made.machine}/${made.id}`,
        verified:
            verifier === undefined || verifier.verified === null
                ? null
                : { by: verifierOf(verifier.verified, verifier.machine), evidence: verifier.verified },
        retired: retirer?.retired ?? null,
    };
}

/** One project's remote branches not in its integration branch, as one machine's clone saw them. */
export type BranchScan = { project: string; machine: string; branches: RemoteBranch[]; landed: number };

/**
 * Items for the remote branches of one project's scan, each with its owner, task, verify pass and retirement (a). A
 * branch no segment, task or sha names is owned by the machine that asked for its last push (`pushes`).
 */
export function branchItems(
    scan: BranchScan,
    machines: readonly string[],
    tasks: readonly MachineTask[],
    pushes: readonly LandingPush[],
): LandingItem[] {
    return scan.branches.map((branch): LandingItem => {
        const pushed = pushes
            .filter((push) => push.project === scan.project && push.branch === branch.name)
            .sort((a, b) => b.at.localeCompare(a.at))[0];
        const named = branchOwner(branch.name, machines);
        const owner = named ?? pushed?.by ?? null;
        const match = matchTask(tasks, scan.project, branch.name, branch.tip, owner);
        const done = match.made?.doneAt ? Date.parse(match.made.doneAt) : 0;
        return {
            project: scan.project,
            source: "branch",
            ref: branch.name,
            key: `${scan.project} ${branch.name}`,
            sha: branch.tip,
            commits: branch.commits,
            since: new Date(Math.max(Date.parse(branch.pushedAt), done)).toISOString(),
            owner: named ?? match.made?.machine ?? pushed?.by ?? null,
            task: match.task ?? (pushed?.task ? `${pushed.by}/${pushed.task}` : null),
            verified: match.verified,
            retired: match.retired,
            held: null,
            status: "grace",
            to: null,
            actedAt: null,
        };
    });
}

/**
 * Done and dropped tasks whose commit is not in the integration branch and that no branch item already carries (c),
 * and those whose commit is in no clone at all (`missing`: nothing to offer or verify, so only named).
 */
export function taskItems(tasks: readonly MachineTask[], branches: readonly LandingItem[], at: Date): LandingItem[] {
    return tasks.flatMap((task): LandingItem[] => {
        if (task.commit === null || (!task.missing && (task.open === null || task.open === 0))) return [];
        const commit = task.commit;
        const carried = branches.some(
            (item) => item.project === task.project && (item.ref === task.branch || sameSha(item.sha, commit)),
        );
        if (carried) return [];
        const match = matchTask(tasks, task.project, task.branch, commit, task.machine);
        return [
            {
                project: task.project,
                source: "task",
                ref: task.branch ?? "(no branch)",
                key: `${task.project} ${task.machine}/${task.id}`,
                sha: commit,
                commits: task.open ?? 0,
                since: task.doneAt ?? at.toISOString(),
                owner: task.machine,
                task: `${task.machine}/${task.id}`,
                verified: match.verified,
                retired: task.retired ?? match.retired,
                held: null,
                status: task.missing ? "missing" : "grace",
                to: null,
                actedAt: null,
            },
        ];
    });
}

/** The projects with an integration branch: this machine's records first, then those the other machines report. */
export function landingProjects(reports: ReadonlyMap<string, LocalLanding>): Map<string, LandingProject> {
    const projects = new Map<string, LandingProject>();
    for (const project of loadProjects()) {
        if (project.landing === undefined) continue;
        const { branch, rail, prOnly } = project.landing;
        projects.set(project.name, { name: project.name, branch, rail: rail ?? null, prOnly: prOnly === true });
    }
    for (const report of reports.values())
        for (const project of report.projects) if (!projects.has(project.name)) projects.set(project.name, project);
    return projects;
}

/** The fleet's machine names, this one included: the owners a branch name can carry. */
export function fleetNames(): string[] {
    const self = hasMachine() ? [loadMachine().name] : [];
    return [...new Set([...self, ...loadFleet().machines.map((machine) => machine.name)])];
}

/**
 * Each project's remote branch scan: its rail machine's (that machine scans its own clone for `fleet check --local`),
 * else another reporting machine's, else this machine's clone, fetched first unless `dryRun`. A project none of them
 * could scan is named in `notes`.
 */
export function branchScans(
    projects: ReadonlyMap<string, LandingProject>,
    reported: readonly BranchScan[],
    patterns: readonly string[],
    dryRun: boolean,
): { scans: BranchScan[]; notes: string[] } {
    const self = hasMachine() ? loadMachine().name : "(unnamed)";
    const registered = new Set(loadProjects().map((entry) => entry.name));
    const scans: BranchScan[] = [];
    const notes: string[] = [];
    for (const project of projects.values()) {
        const mine = reported.filter((scan) => scan.project === project.name);
        const theirs = mine.find((scan) => scan.machine === project.rail) ?? mine[0];
        const dir = paths.projectDir(project.name);
        if (theirs !== undefined) scans.push(theirs);
        else if (!registered.has(project.name) || !isGitRepo(dir))
            notes.push(
                `${project.name}: remote branches not scanned: no report from its rail (${project.rail ?? "none set"}) and no clone here`,
            );
        else {
            const failed = dryRun ? null : fetchOrigin(dir);
            if (failed !== null)
                notes.push(`${project.name}: git fetch origin failed (${failed}); branches as last fetched`);
            if (git(dir, ["rev-parse", "--verify", "--quiet", integrationRef(project.branch)]).code !== 0)
                notes.push(
                    `${project.name}: no origin/${project.branch} in its clone here, so its remote branches were not scanned`,
                );
            else
                scans.push({
                    project: project.name,
                    machine: self,
                    ...remoteBranches(dir, project.name, project.branch, patterns),
                });
        }
    }
    for (const scan of scans)
        if (scan.landed > 0)
            notes.push(
                `${scan.project}: ${scan.landed} matching branches count as landed (squash, cherry-pick, tip or ticket in the log), read on ${scan.machine}`,
            );
    return { scans, notes };
}
