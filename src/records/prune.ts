import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Args } from "../core/args.ts";
import { type Machine, machineSettings, type RetentionConfig } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { addressName } from "../core/persona.ts";
import {
    now,
    out,
    printJson,
    readJson,
    stamp,
    ToliError,
    withLock,
    writeJsonAtomic,
    writeTextAtomic,
} from "../core/util.ts";
import { loadJobs } from "../jobs/jobs.ts";
import { queueOutbox } from "../jobs/outbox.ts";
import { bodyLimit } from "../peer/envelope.ts";
import { loadBacklog, type Task, updateBacklog } from "./backlog.ts";
import { addInboxItem, listInbox } from "./inbox.ts";

export type Retention = Required<RetentionConfig>;

export const DEFAULT_RETENTION: Retention = {
    jobResultsDays: 30,
    jobResultsKeep: 5,
    tasksDays: 90,
    logsDays: 14,
    inboxDays: 14,
};

/** How often the tick posts the dry-run listing to the user's inbox. */
export const PRUNE_REPORT_DAYS = 7;

/** Items the posted weekly report lists before pointing at the full list (fewer when they would pass the limit). */
const REPORT_FIRST_ITEMS = 50;

export type PruneKind = "job-result" | "job-session" | "task" | "log" | "inbox";

export type PruneItem = {
    kind: PruneKind;
    /** Repo-relative path, or the task id. */
    target: string;
    /** The task's or job's project, when the item belongs to one. */
    project?: string;
    ageDays: number;
    action: "delete" | "archive";
    detail: string;
};

type ArchivedTask = Task & { archivedAt: string };
type TaskArchive = { tasks: ArchivedTask[] };

const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP_PREFIX = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;
const TASK_ARCHIVE = "tasks.json";

/** Defaults overlaid with config/machine.json `retention`; every value must be a non-negative integer. */
export function loadRetention(): Retention {
    const configured = machineSettings().retention ?? {};
    const retention = { ...DEFAULT_RETENTION };
    for (const key of Object.keys(DEFAULT_RETENTION) as (keyof Retention)[]) {
        const value = configured[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
            throw new ToliError(`config/machine.json retention.${key} must be a non-negative integer`);
        retention[key] = value;
    }
    return retention;
}

/** Time of a file named by `stamp()` (job results, inbox items), else its mtime. */
function fileTime(path: string, name: string): number {
    const match = STAMP_PREFIX.exec(name);
    return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : statSync(path).mtimeMs;
}

function jobResultItems(at: number, retention: Retention): PruneItem[] {
    const base = paths.jobResultsDir();
    if (!existsSync(base)) return [];
    const projects = new Map(loadJobs().map((job) => [job.name, job.project]));
    const items: PruneItem[] = [];
    for (const job of readdirSync(base).sort()) {
        const dir = join(base, job);
        if (!statSync(dir).isDirectory()) continue;
        const project = projects.get(job);
        const files = readdirSync(dir)
            .filter((name) => name.endsWith(".md"))
            .map((name) => ({ path: join(dir, name), time: fileTime(join(dir, name), name), name }))
            .sort((a, b) => b.time - a.time);
        // Skipped-tick records (src/jobs/jobs.ts) go by age alone: a run spanning many slots must not crowd the
        // newest results out of the kept few.
        const skipped = files.filter((file) => file.name.endsWith("-skipped.md"));
        const results = files.filter((file) => !file.name.endsWith("-skipped.md"));
        for (const [file, detail] of [
            ...results
                .slice(retention.jobResultsKeep)
                .map((file) => [file, `job ${job} result (keeps newest ${retention.jobResultsKeep})`] as const),
            ...skipped.map((file) => [file, `job ${job} skipped-tick record`] as const),
        ]) {
            if (at - file.time <= retention.jobResultsDays * DAY_MS) continue;
            items.push({
                kind: "job-result",
                target: relative(paths.root(), file.path),
                ...(project === undefined ? {} : { project }),
                ageDays: Math.floor((at - file.time) / DAY_MS),
                action: "delete",
                detail,
            });
        }
    }
    return items;
}

/** omp sessions job runs kept (src/jobs/headless.ts): a failed run's for its resume command, a job's last ok runs'. */
function jobSessionItems(at: number, retention: Retention): PruneItem[] {
    const base = join(paths.root(), "state", "job-sessions");
    if (!existsSync(base)) return [];
    const items: PruneItem[] = [];
    for (const runId of readdirSync(base).sort()) {
        const dir = paths.jobSessionDir(runId);
        const info = statSync(dir);
        if (!info.isDirectory() || at - info.mtimeMs <= retention.jobResultsDays * DAY_MS) continue;
        items.push({
            kind: "job-session",
            target: relative(paths.root(), dir),
            ageDays: Math.floor((at - info.mtimeMs) / DAY_MS),
            action: "delete",
            detail: "omp session a job run kept for resuming or examining",
        });
    }
    return items;
}

/** Finished or dropped tasks old enough to leave the active backlog. */
function oldTasks(tasks: Task[], at: number, retention: Retention): Task[] {
    return tasks.filter(
        (task) =>
            (task.status === "done" || task.status === "dropped") &&
            at - Date.parse(task.doneAt ?? task.updatedAt) > retention.tasksDays * DAY_MS,
    );
}

function logItems(at: number, retention: Retention): PruneItem[] {
    const dir = paths.logsDir();
    if (!existsSync(dir)) return [];
    const items: PruneItem[] = [];
    for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        const info = statSync(path);
        if (!info.isFile() || at - info.mtimeMs <= retention.logsDays * DAY_MS) continue;
        items.push({
            kind: "log",
            target: relative(paths.root(), path),
            ageDays: Math.floor((at - info.mtimeMs) / DAY_MS),
            action: "delete",
            detail: "log not written recently",
        });
    }
    return items;
}

/** Acknowledged inbox items (worker results already delivered and seen); unseen items always stay. */
function inboxItems(at: number, retention: Retention): PruneItem[] {
    return listInbox()
        .filter((item) => !item.unseen)
        .map((item) => ({ item, time: fileTime(item.path, item.file) }))
        .filter(({ time }) => at - time > retention.inboxDays * DAY_MS)
        .map(({ item, time }) => ({
            kind: "inbox" as const,
            target: relative(paths.root(), item.path),
            ageDays: Math.floor((at - time) / DAY_MS),
            action: "delete" as const,
            detail: `acknowledged inbox item from ${item.from}`,
        }));
}

/** Everything prune would remove now. Reports (data/reports/, data/projects/<p>/reports/) are never considered. */
export function planPrune(at: Date = now()): PruneItem[] {
    const time = at.getTime();
    const retention = loadRetention();
    const tasks = oldTasks(loadBacklog().tasks, time, retention).map((task) => ({
        kind: "task" as const,
        target: task.id,
        project: task.project,
        ageDays: Math.floor((time - Date.parse(task.doneAt ?? task.updatedAt)) / DAY_MS),
        action: "archive" as const,
        detail: `${task.status} task "${task.title}" -> data/archive/${TASK_ARCHIVE}`,
    }));
    return [
        ...jobResultItems(time, retention),
        ...jobSessionItems(time, retention),
        ...tasks,
        ...logItems(time, retention),
        ...inboxItems(time, retention),
    ];
}

/**
 * Move old finished tasks to data/archive/tasks.json. The archive is written before the backlog, so a crash in
 * between leaves a task in both files, never in neither.
 */
function archiveTasks(ids: Set<string>, at: Date): number {
    return updateBacklog((backlog) => {
        const moving = oldTasks(backlog.tasks, at.getTime(), loadRetention()).filter((task) => ids.has(task.id));
        if (moving.length === 0) return 0;
        withLock(paths.lock("task-archive"), () => {
            const archive = readJson<TaskArchive>(paths.archive(TASK_ARCHIVE), { tasks: [] });
            const archivedAt = at.toISOString();
            archive.tasks.push(...moving.map((task) => ({ ...task, archivedAt })));
            writeJsonAtomic(paths.archive(TASK_ARCHIVE), archive);
        });
        const moved = new Set(moving.map((task) => task.id));
        backlog.tasks = backlog.tasks.filter((task) => !moved.has(task.id));
        return moving.length;
    });
}

export function applyPrune(items: PruneItem[], at: Date = now()): void {
    for (const item of items) {
        if (item.kind !== "task") rmSync(join(paths.root(), item.target), { recursive: true, force: true });
    }
    const taskIds = new Set(items.filter((item) => item.kind === "task").map((item) => item.target));
    if (taskIds.size > 0) archiveTasks(taskIds, at);
}

function plural(count: number): string {
    return `${count} item${count === 1 ? "" : "s"}`;
}

function pruneHead(items: PruneItem[], applied: boolean): string {
    return applied
        ? `prune: removed ${plural(items.length)} (tasks archived, not deleted)`
        : `prune (dry run): ${plural(items.length)} would go; nothing changed. Apply with \`bin/toli prune --apply\` only on ${addressName()}'s word.`;
}

function itemRow(item: PruneItem): string {
    return `  ${item.action}\t${item.kind}\t${item.target}\t${item.ageDays}d\t${item.detail}`;
}

export function renderPrune(items: PruneItem[], applied: boolean): string {
    if (items.length === 0) return "prune: nothing to prune";
    return [pruneHead(items, applied), ...items.map(itemRow)].join("\n");
}

/**
 * The weekly report's inbox body: counts per kind and project, then the first items, within the inbox body limit a
 * peer takes (bodyLimit("inbox")); `listFile` (repo-relative, on `machine`) holds every item.
 */
function renderPruneSummary(items: PruneItem[], machine: Machine, listFile: string): string {
    const counts = new Map<string, number>();
    for (const item of items) {
        const key = `${item.kind}\t${item.project ?? "-"}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const head = [
        pruneHead(items, false),
        `The full list (${plural(items.length)}) is on ${machine.name}: ${listFile}`,
        "",
        "By kind and project:",
        ...[...counts].map(([key, count]) => `  ${key}\t${count}`),
        "",
    ];
    // The section line is budgeted at its longest, so the rows chosen never push the finished body over the limit.
    let size = Buffer.byteLength([...head, `First ${items.length} of ${items.length}:`].join("\n"));
    const rows: string[] = [];
    for (const item of items.slice(0, REPORT_FIRST_ITEMS)) {
        const row = itemRow(item);
        size += Buffer.byteLength(row) + 1;
        if (size > bodyLimit("inbox")) break;
        rows.push(row);
    }
    return [...head, `First ${rows.length} of ${items.length}:`, ...rows].join("\n");
}

/**
 * Tick hook: once every PRUNE_REPORT_DAYS, write the full dry-run listing to state/prune-dry-run.txt and post its
 * summary to the user's inbox (a worker queues it for the coordinator's inbox). Never applies anything. Returns a log
 * line, or null when not due.
 */
export function weeklyPruneReport(machine: Machine, at: Date = now()): string | null {
    const last = readJson<{ lastReport?: string }>(paths.pruneState(), {}).lastReport;
    if (last && at.getTime() - Date.parse(last) < PRUNE_REPORT_DAYS * DAY_MS) return null;
    writeJsonAtomic(paths.pruneState(), { lastReport: at.toISOString() });
    const items = planPrune(at);
    if (items.length === 0) return "prune report: nothing to prune";
    writeTextAtomic(paths.pruneDryRun(), `${renderPrune(items, false)}\n`);
    const title = `prune dry run on ${machine.name}: ${plural(items.length)} would go`;
    const body = renderPruneSummary(items, machine, relative(paths.root(), paths.pruneDryRun()));
    if (machine.role === "worker" && machine.coordinator) {
        queueOutbox(machine, title, body, `${stamp(at)}-prune`);
        return `prune report: ${items.length} items, queued for the coordinator inbox`;
    }
    return `prune report: ${items.length} items, ${addInboxItem(machine.name, title, body)}`;
}

export function pruneCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["apply", "json"] });
    args.maxPositional(0);
    const at = now();
    const items = planPrune(at);
    if (args.bool("apply")) applyPrune(items, at);
    if (args.bool("json")) printJson({ applied: args.bool("apply"), items });
    else out(renderPrune(items, args.bool("apply")));
}
