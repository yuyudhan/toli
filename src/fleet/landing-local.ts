// One machine's own part of the landing guard (src/fleet/landing.ts), reported in `fleet check --local --json`: for
// every project with an integration branch (`project set <p> --integration-branch <b>`) cloned here, the commits on
// its local branches and worktrees that no remote holds, its uncommitted files, its done and dropped tasks whose
// recorded commit is not in the integration branch, and the bundles and patches parked in its data folder that the
// integration branch does not hold; on the project's rail machine also origin's branches not in it. Read with plain
// git; the only write is the rail's `git fetch origin`, and none with `--dry-run`.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { hasMachine, loadMachine } from "../core/config.ts";
import { git, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { isJsonObject, run } from "../core/util.ts";
import { loadProjects } from "../projects/projects.ts";
import type { Task } from "../records/backlog.ts";
import { listPushes } from "../records/push-log.ts";
import { type BranchScan, landingSettings } from "./landing.ts";
import {
    branchCommits,
    commitGraph,
    fetchOrigin,
    IntegrationLog,
    integrationRef,
    remoteBranches,
} from "./landing-git.ts";

/** The data folders under `data/projects/<p>/` where bundles and patches wait to be applied somewhere. */
export const PARKED_DIRS = ["bundles", "outbox", "patches", "inbox-patches", "salvage", "parked"] as const;
const BUNDLE = /\.bundle$/;
const PATCH = /\.(patch|diff|mbox)$/;
/** A sha-like token in a task note, or a branch-like one (a word with a `/`). */
const NOTE_REF = /\b[0-9a-f]{7,40}\b|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+/g;
/** A pass verdict: `verified: ...` (docs/verify-brief-template.md) or a `PASS` verdict. */
const PASS = /^(?:verified\b|.*\bPASS\b)/;
/** A note mirrored from one of the task's delegations (src/records/delegation-sync.ts): `<machine>/T<n>: ...`. */
const MIRRORED = /^([\w.-]+\/T\d+): /;
/** A note that records a handback or drop, whatever its reason quotes. */
const CLOSED = /^(?:[\w.-]+\/T\d+:? )?(?:handed (?:the work )?back\b|dropped\b)/;
/** Quoted text in a note: words it reports, not a verdict it gives. */
const QUOTED = /(?<!\w)(?:"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”|‘[^’]*’)(?!\w)/g;
const RETIRED = /^retired:/i;

/** Whether `note` gives a verify pass, own or mirrored: not a handback or drop, and not one that only quotes `PASS`. */
export function isPassNote(note: string): boolean {
    return !CLOSED.test(note) && PASS.test(note.replace(MIRRORED, "").replace(QUOTED, ""));
}

/**
 * A done task's own verify pass: its last pass note, one mirrored from a delegation counting only when that delegation
 * is done and was not handed back. A dropped or handed-back task gave none.
 */
function passNote(task: Task): string | null {
    if (task.status !== "done") return null;
    const own = task.notes.findLast((note) => {
        if (!isPassNote(note)) return false;
        const fid = MIRRORED.exec(note)?.[1];
        if (fid === undefined) return true;
        const state = task.delegates?.[fid];
        return state?.status === "done" && state.handedBack === undefined;
    });
    return own ?? null;
}

/** A done or dropped task's recorded work, judged against its project's integration branch. */
export type LandingTask = {
    id: string;
    project: string;
    status: string;
    commit: string | null;
    branch: string | null;
    doneAt: string | null;
    /** The note that records a verify pass, or null. */
    verified: string | null;
    /** The `retired: ...` note that retires its work, or null. */
    retired: string | null;
    /** Shas and branch names its verify and retire notes name: the work those notes are about. */
    refs: string[];
    /** Commits of `commit` not in the integration branch; null when not judged (no commit, or no clone here). */
    open: number | null;
    /** Its recorded commit is in no ref or object of the clone here: the work may be lost. */
    missing: boolean;
};

/** Commits on a local branch or detached worktree that no remote branch holds. */
export type LocalWork = {
    project: string;
    /** The worktree it is checked out in, else the clone. */
    path: string;
    branch: string | null;
    tip: string;
    commits: number;
    oldestAt: string;
    /** Uncommitted files in that worktree. */
    dirty: number;
};

/** A bundle or patch in the project's data folder and whether the integration branch or a remote holds it. */
export type ParkedFile = { project: string; path: string; kind: "bundle" | "patch"; open: boolean; detail: string };

/** A branch's last push from this machine: the machine that asked for it and its task there. */
export type LandingPush = { project: string; branch: string; by: string; task: string | null; at: string };

export type LocalLanding = {
    /** Each project's landing record on this machine, so the checking machine knows rails it has no record of. */
    projects: { name: string; branch: string; rail: string | null; prOnly: boolean }[];
    tasks: LandingTask[];
    local: LocalWork[];
    /** Worktrees with uncommitted files and no local-only commits: named once they sit `localOnlyHours` unchanged. */
    dirty: { project: string; path: string; files: number; changedAt: string }[];
    files: ParkedFile[];
    /** Who asked for each branch's last push from this machine (data/pushes.jsonl). */
    pushes: LandingPush[];
    /** Origin's branches not in the integration branch, for each project this machine is the rail of. */
    branches: BranchScan[];
    notes: string[];
};

function lines(text: string): string[] {
    return text.split("\n").filter((line) => line !== "");
}

/** `git worktree list --porcelain`: each worktree's path, branch (null when detached) and HEAD. */
function worktrees(dir: string): { path: string; branch: string | null; head: string }[] {
    const result = git(dir, ["worktree", "list", "--porcelain"]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n\n").flatMap((block) => {
        const path = /^worktree (.+)$/m.exec(block)?.[1];
        const head = /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1];
        if (path === undefined || head === undefined || /^bare$/m.test(block)) return [];
        const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null;
        return [{ path, branch, head }];
    });
}

/** The paths a `git status --porcelain=v1 -z` lists (a rename's source left out). */
function statusPaths(stdout: string): string[] {
    const fields = stdout.split("\0");
    const found: string[] = [];
    for (let i = 0; i < fields.length; i++) {
        const field = fields[i] ?? "";
        if (field.length < 4) continue;
        found.push(field.slice(3));
        if (field[0] === "R" || field[0] === "C") i++;
    }
    return found;
}

/** A worktree's uncommitted files and when the newest was changed (deleted ones have no time; else the worktree's). */
function uncommitted(tree: string): { files: number; changedAt: string } {
    const changed = statusPaths(git(tree, ["status", "--porcelain=v1", "-z"]).stdout);
    let newest = 0;
    for (const file of changed) {
        try {
            newest = Math.max(newest, lstatSync(join(tree, file)).mtimeMs);
        } catch {
            // deleted in the worktree: its removal has no time of its own
        }
    }
    const at = newest > 0 ? newest : statSync(tree).mtimeMs;
    return { files: changed.length, changedAt: new Date(at).toISOString() };
}

/** Local branches and detached worktrees with commits no remote branch holds (b). */
function localWork(project: string, dir: string): { local: LocalWork[]; dirty: LocalLanding["dirty"] } {
    const trees = worktrees(dir);
    const heads = lines(git(dir, ["for-each-ref", "refs/heads", "--format=%(refname:short)%09%(objectname)"]).stdout)
        .map((line) => line.split("\t"))
        .flatMap(([branch, tip]): { branch: string | null; tip: string }[] => (branch && tip ? [{ branch, tip }] : []));
    for (const tree of trees) if (tree.branch === null) heads.push({ branch: null, tip: tree.head });
    const dirtyOf = new Map(trees.map((tree) => [tree.path, uncommitted(tree.path)]));
    const local: LocalWork[] = [];
    for (const head of heads) {
        const times = lines(git(dir, ["log", "--format=%ct", head.tip, "--not", "--remotes"]).stdout);
        const oldest = times.at(-1);
        if (oldest === undefined) continue;
        const tree = trees.find((entry) =>
            head.branch === null ? entry.branch === null && entry.head === head.tip : entry.branch === head.branch,
        );
        const path = tree?.path ?? dir;
        local.push({
            project,
            path,
            branch: head.branch,
            tip: head.tip,
            commits: times.length,
            oldestAt: new Date(Number(oldest) * 1000).toISOString(),
            dirty: tree === undefined ? 0 : (dirtyOf.get(tree.path)?.files ?? 0),
        });
    }
    const chased = new Set(local.map((work) => work.path));
    const dirty = trees.flatMap((tree) => {
        const found = dirtyOf.get(tree.path);
        return found !== undefined && found.files > 0 && !chased.has(tree.path)
            ? [{ project, path: tree.path, ...found }]
            : [];
    });
    return { local, dirty };
}

/** The task's notes that verify or retire it, and the refs its notes name (c). */
function taskRecord(task: Task): LandingTask {
    const verified = passNote(task);
    const retired = [...task.notes].reverse().find((note) => RETIRED.test(note)) ?? null;
    const refs = new Set<string>();
    for (const note of [verified, retired]) for (const match of note?.matchAll(NOTE_REF) ?? []) refs.add(match[0]);
    return {
        id: task.id,
        project: task.project,
        status: task.status,
        commit: task.commit ?? null,
        branch: task.workspace?.branch ?? null,
        doneAt: task.doneAt ?? null,
        verified,
        retired,
        refs: [...refs],
        open: null,
        missing: false,
    };
}

/** Judge each task's commit against the integration branch, in one rev-list per project. */
function judgeTasks(dir: string, log: IntegrationLog, tasks: LandingTask[]): void {
    const withCommit = tasks.filter((task) => task.commit !== null);
    if (withCommit.length === 0) return;
    const check = run(["git", "-C", dir, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
        stdin: withCommit.map((task) => `${task.commit}^{commit}`).join("\n"),
    });
    const resolved = lines(check.stdout).map((line) => (line.endsWith(" commit") ? line.split(" ")[0] : undefined));
    const known = withCommit.flatMap((task, index) => {
        const sha = resolved[index];
        if (sha === undefined) task.missing = true;
        return sha === undefined ? [] : [{ task, sha }];
    });
    const graph = commitGraph(dir, [...new Set(known.map((entry) => entry.sha))], log.ref);
    for (const { task, sha } of known) {
        const shas = branchCommits(graph, sha);
        task.open = log.verdict(shas, sha, task.branch).commits;
    }
}

/** A patch's `Subject:` lines, without the `[PATCH n/m]` prefix. */
function patchSubjects(text: string): string[] {
    return [...text.matchAll(/^Subject: (?:\[[^\]]*\] )?(.+)$/gm)].flatMap((match) =>
        match[1] ? [match[1].trim()] : [],
    );
}

/** Whether the integration branch's tree already holds `file`'s changes: it reverse-applies to a private index. */
function reverseApplies(dir: string, ref: string, file: string): boolean {
    const index = join(tmpdir(), `toli-landing-index-${process.pid}`);
    try {
        const env = { GIT_INDEX_FILE: index };
        if (run(["git", "-C", dir, "read-tree", ref], { env }).code !== 0) return false;
        return run(["git", "-C", dir, "apply", "--cached", "--check", "-R", file], { env }).code === 0;
    } finally {
        rmSync(index, { force: true });
    }
}

/** One bundle or patch in a parked folder, and whether it still holds work (d). */
function parkedFile(project: string, dir: string, log: IntegrationLog, file: string): ParkedFile | null {
    const path = relative(paths.root(), file);
    if (BUNDLE.test(file)) {
        const heads = run(["git", "-C", dir, "bundle", "list-heads", file]);
        if (heads.code !== 0) return { project, path, kind: "bundle", open: true, detail: "not a readable bundle" };
        const tips = [...new Set(lines(heads.stdout).flatMap((line) => line.split(" ")[0] ?? []))];
        const loose = tips.filter((tip) => {
            const contains = git(dir, ["for-each-ref", "--count=1", "--contains", tip, "refs/remotes"]);
            return contains.code !== 0 || contains.stdout.trim() === "";
        });
        return loose.length === 0
            ? { project, path, kind: "bundle", open: false, detail: "every tip is in a remote branch" }
            : {
                  project,
                  path,
                  kind: "bundle",
                  open: true,
                  detail: `${loose.length} of ${tips.length} tips in no remote branch (${loose.map((tip) => tip.slice(0, 9)).join(", ")})`,
              };
    }
    if (!PATCH.test(file)) return null;
    const subjects = patchSubjects(readFileSync(file, "utf8"));
    if (subjects.length > 0 && subjects.every((subject) => log.mentions(subject)))
        return { project, path, kind: "patch", open: false, detail: "every subject is in the integration log" };
    if (reverseApplies(dir, log.ref, file))
        return { project, path, kind: "patch", open: false, detail: "it reverse-applies to the integration branch" };
    return {
        project,
        path,
        kind: "patch",
        open: true,
        detail: "neither reverse-applies to nor is matched by the integration branch",
    };
}

function parkedFiles(project: string, dir: string, log: IntegrationLog): ParkedFile[] {
    return PARKED_DIRS.flatMap((folder) => {
        const base = join(paths.projectDataDir(project), folder);
        if (!existsSync(base) || !statSync(base).isDirectory()) return [];
        return readdirSync(base, { recursive: true, encoding: "utf8" })
            .sort()
            .flatMap((name) => parkedFile(project, dir, log, join(base, name)) ?? []);
    });
}

/**
 * This machine's part of the landing guard over its own clones and backlog, for each project with an integration
 * branch: its local-only work, tasks and parked files and, on the project's rail, origin's branches (fetched first when
 * `fetch`). Null when no project here has an integration branch.
 */
export function localLanding(tasks: Task[], fetch: boolean): LocalLanding | null {
    const projects = loadProjects().filter((project) => project.landing !== undefined);
    if (projects.length === 0) return null;
    const self = hasMachine() ? loadMachine().name : "(unnamed)";
    const report: LocalLanding = {
        projects: [],
        tasks: [],
        local: [],
        dirty: [],
        files: [],
        branches: [],
        pushes: [],
        notes: [],
    };
    // Who asked for each branch's last push from this machine, newest record winning.
    const latestPushes = [
        ...new Map(
            listPushes().map((push) => [
                `${push.project} ${push.branch}`,
                { project: push.project, branch: push.branch, by: push.by, task: push.task, at: push.at },
            ]),
        ).values(),
    ];
    for (const project of projects) {
        const landing = project.landing;
        if (landing === undefined) continue;
        const { branch } = landing;
        report.projects.push({
            name: project.name,
            branch,
            rail: landing.rail ?? null,
            prOnly: landing.prOnly === true,
        });
        const mine = tasks
            .filter((task) => task.project === project.name && (task.status === "done" || task.status === "dropped"))
            .map(taskRecord)
            .filter(
                (task) =>
                    task.commit !== null || task.branch !== null || task.verified !== null || task.retired !== null,
            );
        report.tasks.push(...mine);
        report.pushes.push(...latestPushes.filter((push) => push.project === project.name));
        const dir = paths.projectDir(project.name);
        if (!isGitRepo(dir)) {
            report.notes.push(`${project.name}: not cloned here`);
            continue;
        }
        const work = localWork(project.name, dir);
        report.local.push(...work.local);
        report.dirty.push(...work.dirty);
        const rail = landing.rail === self;
        const failed = rail && fetch ? fetchOrigin(dir) : null;
        if (failed !== null)
            report.notes.push(`${project.name}: git fetch origin failed (${failed}); branches as last fetched`);
        const log = new IntegrationLog(dir, integrationRef(branch));
        if (!log.exists()) {
            report.notes.push(
                `${project.name}: no origin/${branch} in its clone (fetch it, or fix --integration-branch)`,
            );
            continue;
        }
        judgeTasks(dir, log, mine);
        report.files.push(...parkedFiles(project.name, dir, log));
        if (rail) {
            const scan = remoteBranches(dir, project.name, branch, landingSettings().patterns);
            report.branches.push({ project: project.name, machine: self, ...scan });
        }
    }
    return report;
}

/** Another machine's `landing` field, or null when it is not shaped like one. */
export function parseLocalLanding(value: unknown): LocalLanding | null {
    if (!isJsonObject(value)) return null;
    const lists = ["projects", "tasks", "local", "dirty", "files", "branches"] as const;
    const objects = (entries: unknown): boolean => Array.isArray(entries) && entries.every(isJsonObject);
    if (!lists.every((key) => objects(value[key]))) return null;
    const notes = value.notes;
    if (!Array.isArray(notes) || !notes.every((note) => typeof note === "string")) return null;
    // `pushes` is newer than the other fields: a machine on an older toli reports none.
    const pushes = Array.isArray(value.pushes) && value.pushes.every(isJsonObject) ? value.pushes : [];
    return { ...value, pushes } as LocalLanding;
}
