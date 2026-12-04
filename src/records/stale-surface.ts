// The tick's stale-task wake: every newly stale active task (src/records/stale.ts) goes to the inbox in one item, a
// `[toli wake]` for the lead, once per ended run. A dead jawan's task is re-dispatched first (src/records/redispatch.ts);
// a parked subagent's and every other one stays with the lead through this item.
import { relative } from "node:path";
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import type { Task } from "./backlog.ts";
import { addInboxItem } from "./inbox.ts";
import { findStaleTasks, fromName, type StaleTask, staleTaskMinutes } from "./stale.ts";
import { redispatchCommand, staleLine } from "./stale-line.ts";

type SurfacedState = { surfaced: Record<string, string> };

/** What makes a stale finding new: the run's end, or for a task with no jawan, when it became active. */
function surfaceKey(task: StaleTask): string {
    return `${task.reason}:${task.endedAt ?? ""}:${task.agent ?? ""}`;
}

/**
 * The tick's oversight: post every newly stale active task among `tasks` to the inbox in one item (a `[toli wake]`
 * for the lead), once per ended run; a task with no jawan recorded waits the same grace minutes from its last change.
 * Returns the log line, or null when nothing is new.
 */
export function surfaceStaleTasks(tasks: Task[], at: Date = now()): string | null {
    const graceMs = staleTaskMinutes() * 60_000;
    const stale = findStaleTasks(tasks, at).filter(
        (task) =>
            task.reason !== "waiting" &&
            (task.reason !== "none" || at.getTime() - Date.parse(task.changedAt) >= graceMs),
    );
    const fresh = withLock(paths.lock("stale-tasks"), () => {
        const state = readJson<SurfacedState>(paths.staleTasksState(), { surfaced: {} });
        const surfaced = state.surfaced ?? {};
        const ids = new Set(stale.map((task) => task.id));
        const news = stale.filter((task) => surfaced[task.id] !== surfaceKey(task));
        const next: Record<string, string> = {};
        for (const [id, key] of Object.entries(surfaced)) if (ids.has(id)) next[id] = key;
        for (const task of news) next[task.id] = surfaceKey(task);
        writeJsonAtomic(paths.staleTasksState(), { surfaced: next });
        return news;
    });
    if (fresh.length === 0) return null;
    const path = addInboxItem(
        fromName(),
        `${fresh.length} active task${fresh.length === 1 ? " has" : "s have"} no live run`,
        [
            "Lead: nothing is working on these. Re-dispatch each now (put any recorded answer in its brief), or hold,",
            "drop or close it. Its jawan's last line says what it stopped on.",
            "",
            ...fresh.map((task) => `- ${staleLine(task, at)}\n  ${redispatchCommand(task)}`),
        ].join("\n"),
    );
    return `stale tasks: ${fresh.map((task) => task.id).join(", ")} posted to ${relative(paths.root(), path)}`;
}
