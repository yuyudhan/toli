// The landing guard's lines (src/fleet/landing.ts): each names one piece of work by project, ref, tip and owner, as
// `fleet check` prints them and the hourly fleet update posts them, until the work lands or is retired.
import { realpathSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { waited } from "../core/util.ts";
import type { LandingItem, LandingProject, LandingReport, LandingStatus, LocalItem } from "./landing.ts";

/** A path under the toli root, or under what that root resolves to (git reports resolved paths), as relative to it. */
export function shortPath(path: string): string {
    for (const base of [paths.root(), resolvedRoot()]) {
        const root = `${base}/`;
        if (path.startsWith(root)) return path.slice(root.length);
    }
    return path;
}

function resolvedRoot(): string {
    try {
        return realpathSync(paths.root());
    } catch {
        return paths.root();
    }
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** `landing: <project> <branch>@<sha> owner <box>/<Tn> offered <age> ago, rail <box>` (or what holds it back). */
export function itemLine(item: LandingItem, project: LandingProject | undefined, at: Date): string {
    const owner = item.task ?? item.owner ?? "unknown";
    const age = item.actedAt === null ? "" : ` ${waited(at.getTime() - Date.parse(item.actedAt))} ago`;
    const did: Partial<Record<LandingStatus, string>> = {
        offered: `offered${age}`,
        "verify-delegated": `verify delegated to ${item.to ?? "?"}${age}`,
        "verify-returned": `verify came back from ${item.to ?? "?"}${age} without a pass`,
        "pr-asked": `PR asked of ${item.to ?? "?"}${age}`,
        "no-rail": "not offered: no rail for the project",
        "no-verifier": "not verified: no other machine can verify it",
        waiting: "waiting for a later run (oversight.landingActionsPerRun)",
        missing: "its commit is in no clone here: the work may be lost",
        offer: "not offered yet",
        verify: "no verify delegated yet",
        "pr-needed": "no PR asked for yet",
    };
    return `landing: ${item.project} ${item.ref}@${item.sha.slice(0, 9)} owner ${owner} ${did[item.status] ?? item.status}, rail ${project?.rail ?? "none"}`;
}

/** `landing: <project> <branch>@<sha> owner <box> local-only in <path>: <n> commits, oldest <age> old`. */
export function localLine(item: LocalItem, at: Date): string {
    const dirty = item.dirty > 0 ? `, ${plural(item.dirty, "uncommitted file")}` : "";
    const age = waited(at.getTime() - Date.parse(item.oldestAt));
    return `landing: ${item.project} ${item.branch ?? "(detached)"}@${item.sha.slice(0, 9)} owner ${item.machine} local-only in ${shortPath(item.path)}: ${plural(item.commits, "commit")}, oldest ${age} old${dirty}`;
}

/** `landing: <project> <branch>@<sha> owner <box> with rail <box> since <date> (<rail task>)`: named once. */
export function railLine(item: LocalItem, rail: { id: string; since: string }): string {
    const box = rail.id.slice(0, rail.id.indexOf("/"));
    return `landing: ${item.project} ${item.branch ?? "(detached)"}@${item.sha.slice(0, 9)} owner ${item.machine} with rail ${box} since ${rail.since.slice(0, 10)} (${rail.id})`;
}

/** `landing: <project> uncommitted in <path> owner <box>: <n> files, last changed <age> ago`. */
export function dirtyLine(entry: LandingReport["dirty"][number], at: Date): string {
    const age = waited(at.getTime() - Date.parse(entry.changedAt));
    return `landing: ${entry.project} uncommitted in ${shortPath(entry.path)} owner ${entry.machine}: ${plural(entry.files, "file")}, last changed ${age} ago`;
}

/** `landing: <project> bundle|patch <path> on <box>: <why it still holds work>`. */
export function fileLine(file: LandingReport["files"][number]): string {
    return `landing: ${file.project} ${file.kind} ${shortPath(file.path)} on ${file.machine}: ${file.detail}`;
}

/** `landing-blind: <box> (<why>): last known <age> ago: <its lines>`. */
export function blindLine(entry: LandingReport["blind"][number], at: Date): string {
    const when = entry.knownAt === null ? "" : ` ${waited(at.getTime() - Date.parse(entry.knownAt))} ago`;
    const known = entry.known.length === 0 ? "no work known on it" : `last known${when}: ${entry.known.join("; ")}`;
    return `landing-blind: ${entry.machine} (${entry.reason}): ${known}`;
}

/** The fleet check's landing section: what was done, then every named line. Empty when there is nothing to say. */
export function landingSection(report: LandingReport): string[] {
    if (report.actions.length === 0 && report.lines.length === 0) return [];
    const head = `Landing (work not in its integration branch${report.dryRun ? "; dry run, nothing was sent" : ""}):`;
    return ["", head, ...report.actions.map((line) => `- ${line}`), ...report.lines.map((line) => `- ${line}`)];
}

/** The landing part of the fleet check's title: `3 landing items named, 2 actions`, or "" when none. */
export function landingTitle(report: LandingReport | null): string {
    if (report === null) return "";
    const named = report.lines.filter((line) => line.startsWith("landing:")).length;
    const parts = [
        named > 0 ? `${plural(named, "landing item")} named` : "",
        report.dryRun ? "" : report.actions.length > 0 ? plural(report.actions.length, "landing action") : "",
    ];
    return parts.filter((part) => part !== "").join(", ");
}
