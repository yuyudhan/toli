// The command line of every headless omp run toli starts: spawned jawans (src/harness/harness.ts headlessCommand),
// `bin/toli exec` and scheduled jobs.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ToliError } from "../core/util.ts";

/** Where an omp run keeps its session and, to resume it, the session file to continue. */
export type OmpSession = { dir: string; resume?: string | undefined };

/** The levels omp's `--thinking` flag takes (`omp --help`). */
export const OMP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
export type ThinkingLevel = (typeof OMP_THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
    return (OMP_THINKING_LEVELS as readonly unknown[]).includes(value);
}

/** A thinking flag's value: absent stays absent; anything else must be a level omp takes. */
export function parseOptionalThinking(value: string | undefined, label = "--thinking"): ThinkingLevel | undefined {
    if (value === undefined || isThinkingLevel(value)) return value;
    throw new ToliError(`${label} must be one of ${OMP_THINKING_LEVELS.join(", ")} (got "${value}")`);
}

/**
 * Flags every headless omp run gets. `--wait-async` keeps print mode alive while background work the run started (an
 * async `task` subagent, a background `bash` build or poll) is still going and wakes the session with each result;
 * without it omp ends at the first turn that yields and cancels that work. There is no `--max-time` unless the caller
 * asked for one: toli stops a run only when it stalls (src/jawans/progress.ts). A run that works outside toli's root
 * gets two files of the root, which omp would not find from there: `--config` loads toli's committed overlay
 * (`.omp/config.yml`: no subagent request budget), and `-e` (omp's documented `--extension`) loads the redaction-only
 * extension (src/harness/redact-extension.ts), because omp discovers toli's `.omp/extensions/toli.ts` (which carries
 * the same hook) only when it starts in toli's folder, so command output would reach its session log unmasked.
 */
export function headlessOmpFlags(
    cwd: string,
    root: string,
    maxTime: string | null,
    session: OmpSession | null,
): string[] {
    const overlay = join(root, ".omp", "config.yml");
    const redaction = join(root, "src", "harness", "redact-extension.ts");
    return [
        "omp",
        "-p",
        "--wait-async",
        "--cwd",
        cwd,
        "--no-title",
        "--approval-mode",
        "yolo",
        ...(maxTime === null ? [] : ["--max-time", maxTime]),
        ...(cwd !== root && existsSync(overlay) ? ["--config", overlay] : []),
        ...(cwd !== root && existsSync(redaction) ? ["-e", redaction] : []),
        ...(session === null ? [] : ["--session-dir", session.dir]),
        ...(session?.resume === undefined ? [] : ["--resume", session.resume]),
    ];
}

/**
 * The argv for one headless omp run of `prompt` in toli's `root` (scheduled jobs, `bin/toli exec`); a `thinking` level
 * replaces the one omp would pick itself.
 */
export function headlessOmpArgs(
    prompt: string,
    root: string,
    maxTime: string | null,
    model: string | null = null,
    session: OmpSession | null = null,
    thinking: ThinkingLevel | null = null,
): string[] {
    return [
        ...headlessOmpFlags(root, root, maxTime, session),
        ...(model === null ? [] : ["--model", model]),
        ...(thinking === null ? [] : ["--thinking", thinking]),
        prompt,
    ];
}
