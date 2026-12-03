// What the landing guard (src/fleet/landing.ts) does about work not in its integration branch, once per tip sha: a
// verified branch is offered to the project's rail by `bin/toli talk`, an unverified one gets a verify delegated to a
// machine other than its owner (`bin/toli delegate --verify`), a branch of a PR-only project gets a PR-needed line
// instead of an offer, and local-only commits past `oversight.localOnlyHours` are told to their machine. What was done
// is kept in data/landing.json (`acted`, by action and work, with the tip it was done for: a moved tip acts again),
// with each machine's last-known work (`known`) for when it cannot be reached. A dry run reads only. Settled work is not
// chased (src/fleet/landing-handoff.ts): a delegated verify that came back without a pass is no longer named, one that
// passed is offered, and local-only work its owner handed to the project's rail is named once (`acted` `rail|...`).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bunArgv } from "../core/bun-argv.ts";
import { hasMachine, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { readJson, runAsync, withLock, writeJsonAtomic } from "../core/util.ts";
import { clientFor, projectForge } from "../forge/forge.ts";
import { loadProjects } from "../projects/projects.ts";
import {
    branchItems,
    branchScans,
    fleetNames,
    type LandingItem,
    type LandingProject,
    type LandingReport,
    type LandingSettings,
    type LandingStatus,
    type LocalItem,
    landingProjects,
    landingSettings,
    type MachineTask,
    taskItems,
} from "./landing.ts";
import { railHandoff, taskLists, verifyBack } from "./landing-handoff.ts";
import type { LocalLanding } from "./landing-local.ts";
import { blindLine, dirtyLine, fileLine, itemLine, localLine, railLine } from "./landing-text.ts";
import type { LocalOversight } from "./oversight-local.ts";
import { rankMachines } from "./pick.ts";
import type { FleetEntry } from "./resources.ts";

const COMMAND_TIMEOUT_MS = 120_000;
const EVIDENCE_MAX = 300;
const DELEGATION_TITLE_MAX = 180;
const HOUR_MS = 3_600_000;

type Acted = { sha: string; at: string; to: string };
export type LandingState = { acted: Record<string, Acted>; known: Record<string, { at: string; lines: string[] }> };

type ItemKind = "offer" | "verify" | "pr-needed";
type Kind = ItemKind | "tell";
/** The status an item has once its action is done. */
const DONE: Record<ItemKind, LandingStatus> = {
    offer: "offered",
    verify: "verify-delegated",
    "pr-needed": "pr-asked",
};

/** One action the run takes (or, dry, would take). */
type Plan<K extends Kind = Kind> = {
    kind: K;
    key: string;
    sha: string;
    to: string;
    args: string[];
    line: string;
    brief?: { path: string; text: string };
};

function loadState(): LandingState {
    const state = readJson<Partial<LandingState>>(paths.landingState(), {});
    return { acted: state.acted ?? {}, known: state.known ?? {} };
}

/** `bin/toli <args>` from this CLI; null when it exited 0, else why not. */
async function toli(args: string[]): Promise<string | null> {
    const result = await runAsync(bunArgv([paths.codeBin(), ...args]), { timeoutMs: COMMAND_TIMEOUT_MS });
    if (result.timedOut) return `timed out after ${COMMAND_TIMEOUT_MS / 1000}s`;
    if (result.code === 0) return null;
    return (result.stderr || result.stdout).trim().split("\n")[0] ?? `exit ${result.code}`;
}

/** The open PR/MR source branches of a project registered here, or why they could not be read. */
async function openPrs(project: string): Promise<Set<string> | string> {
    const registered = loadProjects().find((entry) => entry.name === project);
    if (registered === undefined) return "not registered here";
    try {
        const prs = await clientFor(projectForge(registered), paths.projectDir(project)).list();
        return new Set(prs.filter((pr) => pr.state === "open").map((pr) => pr.source));
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

/** A machine other than the owner and this one to verify `project`'s work: the lightest queue first (src/fleet/pick.ts). */
function verifier(entries: FleetEntry[], project: string, owner: string | null): string | null {
    const others = entries.filter((entry) => !entry.local && entry.machine !== owner);
    // A verify is no ship work: a machine verify-only for the project takes it, so it is ranked as scout work.
    return rankMachines(others, { name: project, urlKnown: true, shape: "scout" }).machine;
}

/** The title of the verify the guard delegates for `item`: how its task is found on the verifier when it comes back. */
function verifyTitle(item: LandingItem, project: LandingProject): string {
    return `Verify ${item.ref}@${item.sha.slice(0, 9)} for ${project.branch}`.slice(0, DELEGATION_TITLE_MAX);
}

/** The brief a delegated verify of `item` runs (docs/verify-brief-template.md's checks, for a branch or commit). */
function verifyBrief(item: LandingItem, project: LandingProject, self: string): string {
    return [
        "TOLI_BRIEF v1",
        "",
        `# Verify ${item.project} ${item.ref}@${item.sha.slice(0, 9)} before it lands in ${project.branch}`,
        "",
        "Work: verify",
        "",
        "## Goal",
        "",
        `- Objective: the landing guard (bin/toli fleet check on ${self}) found ${item.ref} at ${item.sha} with ${item.commits} commit${item.commits === 1 ? "" : "s"} not in ${project.branch} and no verify PASS on record (owner ${item.task ?? item.owner ?? "unknown"}). Check that work independently: read its diff against origin/${project.branch}, run the project's checks on it the way its notes allow, and judge it against the task's own brief when one is named.`,
        "- Constraints: read-only toward the remote: never push, merge, rebase or delete a branch; never edit the work. Commit nothing.",
        "- Validate: the project's own test or check command from its notes, run on that commit; paste the command and its tail.",
        `- Stop when: you have a verdict. PASS: \`bin/toli task done <this task> --commit ${item.sha} --note "verified: ${item.ref}@${item.sha.slice(0, 9)} PASS: <one line of evidence>"\`. Gaps: \`bin/toli task done <this task> --note "verify GAPS ${item.ref}@${item.sha.slice(0, 9)}: <the gaps>"\`.`,
        "- Record: the task's report with the evidence.",
        "",
        "## Project",
        "",
        `- Name: ${item.project}`,
        `- Integration branch: ${project.branch}${project.rail === null ? "" : ` (rail ${project.rail})`}`,
        "",
    ].join("\n");
}

/** The action `item` needs next, or the status that says why none is taken. */
function planItem(
    item: LandingItem,
    project: LandingProject | undefined,
    prs: Set<string> | string | undefined,
    pick: () => string | null,
    self: string,
): Plan<ItemKind> | LandingStatus {
    if (project === undefined) return "no-rail";
    const sha9 = item.sha.slice(0, 9);
    if (project.prOnly) {
        if (prs instanceof Set && prs.has(item.ref)) return "pr-open";
        const to = project.rail ?? item.owner;
        if (to === null) return "no-rail";
        const words = `landing: ${item.project} ${item.ref} ${item.sha} has ${item.commits} commit${item.commits === 1 ? "" : "s"} not in ${project.branch} and no open PR: open one for it (${item.project} lands by PR only, never merge)`;
        return {
            kind: "pr-needed",
            key: item.key,
            sha: item.sha,
            to,
            args: ["talk", to, words],
            line: `PR needed for ${item.project} ${item.ref}@${sha9}: told ${to}`,
        };
    }
    if (item.verified !== null) {
        if (project.rail === null) return "no-rail";
        const evidence = item.verified.evidence.slice(0, EVIDENCE_MAX);
        const words = `landing offer: ${item.project} ${item.ref} ${item.sha} verify PASS by ${item.verified.by}: ${evidence} -> land it in ${project.branch} (${item.commits} commit${item.commits === 1 ? "" : "s"} not in it, owner ${item.task ?? item.owner ?? "unknown"})`;
        return {
            kind: "offer",
            key: item.key,
            sha: item.sha,
            to: project.rail,
            args: ["talk", project.rail, words],
            line: `offer ${item.project} ${item.ref}@${sha9} to ${project.rail}`,
        };
    }
    const to = pick();
    if (to === null) return "no-verifier";
    const slug = item.ref.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    const path = join(paths.projectBriefsDir(item.project), `landing-verify-${slug}-${sha9}.md`);
    const title = verifyTitle(item, project);
    return {
        kind: "verify",
        key: item.key,
        sha: item.sha,
        to,
        args: ["delegate", to, title, "--brief", path, "--project", item.project, "--verify"],
        line: `verify ${item.project} ${item.ref}@${sha9}: delegated to ${to}`,
        brief: { path, text: verifyBrief(item, project, self) },
    };
}

/** Carry out one plan; null when done, else why not. */
async function carry(plan: Plan): Promise<string | null> {
    if (plan.brief !== undefined) {
        mkdirSync(dirname(plan.brief.path), { recursive: true });
        writeFileSync(plan.brief.path, plan.brief.text);
    }
    return await toli(plan.args);
}

/** Each reachable machine's own landing report, and the machines whose work could not be read, with why. */
function collect(
    entries: FleetEntry[],
    reports: Map<string, LocalOversight | string>,
): { landing: Map<string, LocalLanding>; blind: { machine: string; reason: string }[] } {
    const landing = new Map<string, LocalLanding>();
    const blind: { machine: string; reason: string }[] = [];
    for (const entry of entries) {
        const report = reports.get(entry.machine);
        if (!entry.reachable || entry.resources === null)
            blind.push({ machine: entry.machine, reason: entry.reasons.join("; ") || "not reachable" });
        else if (report === undefined || typeof report === "string")
            blind.push({ machine: entry.machine, reason: report ?? "no report" });
        else if (report.landing === undefined)
            blind.push({ machine: entry.machine, reason: "its toli reports no landing work (an older release)" });
        else if (report.landing !== null) landing.set(entry.machine, report.landing);
    }
    return { landing, blind };
}

/**
 * The landing guard's run over the fleet check's reports: null when no machine has a project with an integration
 * branch. Acts (fetch, talk, delegate, records) only when `act`; otherwise every action is listed as `would`.
 */
export async function runLanding(
    entries: FleetEntry[],
    reports: Map<string, LocalOversight | string>,
    at: Date,
    act: boolean,
    settings: LandingSettings = landingSettings(),
): Promise<LandingReport | null> {
    const { landing, blind } = collect(entries, reports);
    const projects = landingProjects(landing);
    if (projects.size === 0) return null;
    const self = hasMachine() ? loadMachine().name : "(unnamed)";
    const tasks: MachineTask[] = [...landing].flatMap(([machine, mine]) =>
        mine.tasks.map((task) => ({ ...task, machine })),
    );
    const reported = [...landing.values()].flatMap((mine) => mine.branches);
    const { scans, notes } = branchScans(projects, reported, settings.patterns, !act);
    const machines = fleetNames();
    const pushes = [...landing.values()].flatMap((mine) => mine.pushes);
    const branches = scans.flatMap((scan) => branchItems(scan, machines, tasks, pushes));
    const items = [...branches, ...taskItems(tasks, branches, at)].sort((a, b) => a.since.localeCompare(b.since));
    const state = loadState();
    const report: LandingReport = {
        dryRun: !act,
        items,
        local: [],
        files: [],
        dirty: [],
        blind: [],
        actions: [],
        lines: [],
        notes,
    };
    const prs = new Map<string, Set<string> | string>();
    for (const name of new Set(
        items.filter((item) => projects.get(item.project)?.prOnly).map((item) => item.project),
    )) {
        const open = await openPrs(name);
        prs.set(name, open);
        if (typeof open === "string")
            report.notes.push(`${name}: open PRs not read (${open}); its branches count as having none`);
    }
    let budget = settings.actionsPerRun;
    const lists = taskLists(self);
    /** Local work handed to the rail, named this run: once per tip. */
    const handed: string[] = [];
    const run = async (plan: Plan): Promise<boolean> => {
        if (!act) {
            report.actions.push(`would ${plan.line}`);
            return false;
        }
        const failed = await carry(plan);
        report.actions.push(failed === null ? plan.line : `failed: ${plan.line}: ${failed}`);
        if (failed !== null) return false;
        state.acted[`${plan.kind}|${plan.key}`] = { sha: plan.sha, at: at.toISOString(), to: plan.to };
        return true;
    };
    for (const item of items) {
        if (item.retired !== null) {
            item.status = "retired";
            continue;
        }
        if (item.status === "missing") continue;
        if (at.getTime() - Date.parse(item.since) < settings.graceHours * HOUR_MS) continue;
        const project = projects.get(item.project);
        // A verify this guard delegated for this tip that is over: a pass is offered below, anything else is settled.
        const asked = state.acted[`verify|${item.key}`];
        if (project !== undefined && item.verified === null && asked?.sha === item.sha) {
            const back = verifyBack(lists(asked.to), asked.to, self, verifyTitle(item, project));
            if (back !== null && back.passed !== null) item.verified = { by: back.id, evidence: back.passed };
            else if (back !== null) {
                Object.assign(item, { status: "verify-returned", to: back.id, actedAt: back.at });
                continue;
            }
        }
        const plan = planItem(
            item,
            project,
            prs.get(item.project),
            () => verifier(entries, item.project, item.owner),
            self,
        );
        if (typeof plan === "string") {
            item.status = plan;
            continue;
        }
        const done = DONE[plan.kind];
        const prior = state.acted[`${plan.kind}|${plan.key}`];
        if (prior?.sha === item.sha) Object.assign(item, { status: done, to: prior.to, actedAt: prior.at });
        else if (budget <= 0) item.status = "waiting";
        else {
            budget--;
            const ok = await run(plan);
            Object.assign(item, ok ? { status: done, to: plan.to, actedAt: at.toISOString() } : { status: plan.kind });
        }
    }
    for (const [machine, mine] of landing) {
        for (const work of mine.local) {
            const aged = at.getTime() - Date.parse(work.oldestAt) >= settings.localOnlyHours * HOUR_MS;
            const rail = projects.get(work.project)?.rail ?? null;
            const handoff = rail === null || rail === machine ? null : railHandoff(lists(machine), rail, work.tip);
            const local: LocalItem = {
                machine,
                ...work,
                sha: work.tip,
                flagged: aged && handoff === null,
                toldAt: null,
                rail: handoff,
            };
            report.local.push(local);
            const key = `${machine} ${work.project} ${work.branch ?? work.path}`;
            if (handoff !== null && aged) {
                const prior = state.acted[`rail|${key}`];
                if (prior?.sha === work.tip) local.toldAt = prior.at;
                else {
                    handed.push(railLine(local, handoff));
                    if (act) state.acted[`rail|${key}`] = { sha: work.tip, at: at.toISOString(), to: handoff.id };
                }
            }
            if (!local.flagged) continue;
            const prior = state.acted[`tell|${key}`];
            if (prior?.sha === work.tip) local.toldAt = prior.at;
            else if (budget > 0) {
                budget--;
                const words = `${localLine(local, at)}: push it, or retire it with bin/toli task done <task> --note "retired: ${work.branch ?? work.tip}: <why>"`;
                if (
                    await run({
                        kind: "tell",
                        key,
                        sha: work.tip,
                        to: machine,
                        args: ["talk", machine, words],
                        line: `told ${machine} of ${work.project} ${work.branch ?? "(detached)"}@${work.tip.slice(0, 9)}`,
                    })
                )
                    local.toldAt = at.toISOString();
            }
        }
        for (const file of mine.files) if (file.open) report.files.push({ machine, ...file });
        for (const dirty of mine.dirty)
            report.dirty.push({
                machine,
                ...dirty,
                flagged: at.getTime() - Date.parse(dirty.changedAt) >= settings.localOnlyHours * HOUR_MS,
            });
        for (const note of mine.notes) report.notes.push(`${machine}: ${note}`);
    }
    // Acted on: stuck that long after the action; held back (no rail, no verifier, waiting, failed, missing): after the
    // work itself was pushed or done.
    const stuck = (item: LandingItem): boolean => {
        const from = item.actedAt ?? (item.status === "grace" ? null : item.since);
        return from !== null && at.getTime() - Date.parse(from) >= settings.stuckHours * HOUR_MS;
    };
    const settled: readonly LandingStatus[] = ["retired", "pr-open", "verify-returned"];
    const named = items.filter((item) => !settled.includes(item.status) && stuck(item));
    // What only that machine holds and no other machine can see: its local-only commits, uncommitted files and parked
    // files (its pushed branches are read from origin by the rail or this machine).
    const held = (machine: string): string[] => [
        ...report.local.filter((item) => item.machine === machine && item.flagged).map((item) => localLine(item, at)),
        ...report.dirty
            .filter((entry) => entry.machine === machine && entry.flagged)
            .map((entry) => dirtyLine(entry, at)),
        ...report.files.filter((file) => file.machine === machine).map((file) => fileLine(file)),
    ];
    for (const { machine, reason } of blind) {
        const known = state.known[machine];
        report.blind.push({ machine, reason, knownAt: known?.at ?? null, known: known?.lines ?? [] });
    }
    if (act)
        for (const machine of landing.keys()) state.known[machine] = { at: at.toISOString(), lines: held(machine) };
    report.lines = [
        ...named.map((item) => itemLine(item, projects.get(item.project), at)),
        ...report.local.filter((item) => item.flagged).map((item) => localLine(item, at)),
        ...handed,
        ...report.dirty.filter((entry) => entry.flagged).map((entry) => dirtyLine(entry, at)),
        ...report.files.map(fileLine),
        ...report.blind.map((entry) => blindLine(entry, at)),
    ];
    if (act) withLock(paths.lock("landing"), () => writeJsonAtomic(paths.landingState(), state));
    return report;
}
