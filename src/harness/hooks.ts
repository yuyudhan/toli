// `bin/toli hook <name>`: harness hook entry points. Claude Code runs these from .claude/settings.json
// (written by `bin/toli harness sync`); each reads the hook's JSON on stdin. A hook never fails closed:
// any internal error allows the call, so a toli bug can never block a jawan or the lead's bookkeeping.
// `claude-agent` reports a native subagent running (src/records/agents.ts); Claude Code runs it in the background.
// `lead-build-env` is the omp extension's: it reads no stdin.
import { appendFileSync, closeSync, openSync, readSync } from "node:fs";
import { availableParallelism } from "node:os";
import { hasMachine, loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, readStdin, shellQuote, ToliError, warn } from "../core/util.ts";
import { currentStop } from "../fleet/full.ts";
import { capacityFor } from "../fleet/resources.ts";
import { ensureNodePreloadStub, fakeMediaEnv, leadBuildEnv, machineFakeVideoFile } from "../jawans/env.ts";
import { type HookAgentEvent, reportHookEvent } from "../records/agents.ts";
import { takeWake, wakeFormat, wakeMessage } from "../records/wake.ts";
import { leadNoticeContext, takeSetupNotice } from "../setup/setup.ts";
import { leadGuidance, stopGuidance } from "./guidance.ts";
import { claudeAction, guardDecision, isBrief, jawanEnv } from "./lead-guard.ts";

type ClaudeHookInput = {
    cwd?: string;
    transcript_path?: string;
    hook_event_name?: string;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    agent_id?: string;
    prompt?: string;
};

/** The subagent events `claude-agent` reports, by Claude Code hook event; a tool call is any other event. */
const CLAUDE_AGENT_EVENTS: Record<string, HookAgentEvent> = { SubagentStart: "start", SubagentStop: "stop" };

const TRANSCRIPT_PREFIX_BYTES = 256 * 1024;

/** Whether the session's first user message is a jawan brief (a jawan started with `claude -p` by hand). */
export function transcriptIsBrief(transcriptPath: string): boolean {
    let text: string;
    try {
        const fd = openSync(transcriptPath, "r");
        try {
            const buffer = Buffer.alloc(TRANSCRIPT_PREFIX_BYTES);
            const read = readSync(fd, buffer, 0, buffer.length, 0);
            text = buffer.subarray(0, read).toString("utf8");
        } finally {
            closeSync(fd);
        }
    } catch {
        return false;
    }
    for (const line of text.split("\n")) {
        let entry: { type?: string; isMeta?: boolean; message?: { content?: unknown } };
        try {
            entry = JSON.parse(line) as typeof entry;
        } catch {
            continue;
        }
        if (entry.type !== "user" || entry.isMeta === true) continue;
        const content = entry.message?.content;
        if (typeof content === "string") return isBrief(content);
        if (Array.isArray(content)) {
            const first: unknown = content.find(
                (block: unknown) =>
                    typeof block === "object" && block !== null && "type" in block && block.type === "text",
            );
            const text = typeof first === "object" && first !== null && "text" in first ? first.text : undefined;
            return typeof text === "string" && isBrief(text);
        }
        return false;
    }
    return false;
}

function parseInput(): ClaudeHookInput {
    const raw = readStdin();
    return raw.trim() === "" ? {} : (JSON.parse(raw) as ClaudeHookInput);
}

/** PreToolUse decision for one Claude Code tool call; null means allow (print nothing). */
export function claudePreToolDecision(input: ClaudeHookInput, env: Record<string, string | undefined>): string | null {
    const jawan =
        jawanEnv(env) ||
        (input.agent_id ?? "") !== "" ||
        (input.transcript_path !== undefined && transcriptIsBrief(input.transcript_path));
    const decision = guardDecision(
        { root: paths.root(), cwd: input.cwd ?? process.cwd(), jawan },
        claudeAction(input.tool_name ?? "", input.tool_input ?? {}),
    );
    return decision.allow ? null : decision.reason;
}

/** UserPromptSubmit context for the lead: the guidance plus any results that arrived; null for jawans. */
export function claudePromptContext(input: ClaudeHookInput, env: Record<string, string | undefined>): string | null {
    if (jawanEnv(env) || isBrief(input.prompt ?? "")) return null;
    if (input.cwd !== undefined && input.cwd !== paths.root()) return null;
    // Read before taking: an invalid setting or persona fails without consuming any item.
    const format = wakeFormat();
    const wake = wakeMessage(takeWake(), format);
    return wake === "" ? leadGuidance() : `${leadGuidance()}\n\n${wake}`;
}

/** SessionStart context for the lead: a maintenance STOP in force and the told-once setup notice; null when neither. */
export function claudeSessionContext(input: ClaudeHookInput, env: Record<string, string | undefined>): string | null {
    if (jawanEnv(env)) return null;
    if (input.cwd !== undefined && input.cwd !== paths.root()) return null;
    const stop = currentStop();
    const notice = takeSetupNotice();
    const parts = [
        ...(stop === null ? [] : [stopGuidance(stop)]),
        ...(notice === null ? [] : [leadNoticeContext(notice)]),
    ];
    return parts.length === 0 ? null : parts.join("\n\n");
}

/**
 * Report the subagent a Claude Code hook fired in (`agent_id`, absent in the main session) as running: at its start,
 * after each of its tool calls, and at its stop (src/records/agents.ts reportHookEvent).
 */
export function claudeAgentReport(input: ClaudeHookInput, at: Date): void {
    const id = input.agent_id ?? "";
    if (id === "") return;
    reportHookEvent(paths.root(), id, CLAUDE_AGENT_EVENTS[input.hook_event_name ?? ""] ?? "tool", at);
}

/**
 * The build variables a lead session sets for itself and the native subagents it starts (src/jawans/env.ts
 * `leadBuildEnv`), with the fake-media browser variables (`fakeMediaEnv`), or null in a `bin/toli spawn` jawan, whose
 * supervisor set its own (a live-stack project's without the shim). The Node preload stub is written first; one that
 * cannot be written stays out of NODE_OPTIONS.
 */
export function leadBuildVars(env: Record<string, string | undefined>): Record<string, string> | null {
    if (env.TOLI_ROLE === "jawan") return null;
    // Readable before `init`: an uninitialised machine gets the default capacity.
    const machine: Machine = hasMachine() ? loadMachine() : { name: "", role: "coordinator" };
    return {
        ...leadBuildEnv(env, capacityFor(machine, availableParallelism()).cargoJobs, ensureNodePreloadStub()),
        ...fakeMediaEnv(env, machineFakeVideoFile(machine)),
    };
}

/** The lead's build variables as `export` lines for Claude Code's `CLAUDE_ENV_FILE`, sourced before each Bash call. */
export function claudeBuildExports(env: Record<string, string | undefined>): string | null {
    const vars = leadBuildVars(env);
    if (vars === null) return null;
    return Object.entries(vars)
        .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
        .join("");
}

function guarded(name: string, body: () => void): void {
    try {
        body();
    } catch (error) {
        warn(`toli hook ${name}: ${error instanceof Error ? error.message : String(error)} (allowing)`);
    }
}

export function hookCommand(argv: string[]): void {
    const [name, ...rest] = argv;
    if (rest.length > 0) throw new ToliError(`toli hook ${name ?? ""}: unexpected arguments`);
    switch (name) {
        case "claude-pre-tool":
            guarded(name, () => {
                const reason = claudePreToolDecision(parseInput(), process.env);
                if (reason === null) return;
                out(
                    JSON.stringify({
                        hookSpecificOutput: {
                            hookEventName: "PreToolUse",
                            permissionDecision: "deny",
                            permissionDecisionReason: reason,
                        },
                    }),
                );
            });
            return;
        case "claude-prompt":
        case "claude-session-start":
            guarded(name, () => {
                const input = parseInput();
                const event = name === "claude-prompt" ? "UserPromptSubmit" : "SessionStart";
                const context =
                    name === "claude-prompt"
                        ? claudePromptContext(input, process.env)
                        : claudeSessionContext(input, process.env);
                if (context === null) return;
                out(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
            });
            if (name === "claude-session-start")
                guarded(name, () => {
                    const envFile = process.env.CLAUDE_ENV_FILE ?? "";
                    const exports = claudeBuildExports(process.env);
                    if (envFile !== "" && exports !== null) appendFileSync(envFile, exports);
                });
            return;
        case "lead-build-env":
            out(JSON.stringify(leadBuildVars(process.env) ?? {}));
            return;
        case "claude-agent":
            guarded(name, () => claudeAgentReport(parseInput(), now()));
            return;
        default:
            throw new ToliError(
                "usage: toli hook claude-pre-tool|claude-prompt|claude-session-start|claude-agent (JSON on stdin) | lead-build-env",
            );
    }
}
