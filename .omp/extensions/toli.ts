// The lead's live-session hooks for omp.
//
// omp auto-discovers this file from <repo>/.omp/extensions when the user starts
// `omp` inside toli. Only the main interactive session (the lead) acts:
//   - session_start registers the live session (bin/toli session start), so the
//     OS ticker (bin/toli job tick) leaves due jobs to this session, and takes
//     the told-once setup notice (`bin/toli setup notice --json`): shown to
//     the user as a notification and handed to the lead on the first turn only;
//   - every turn (before_agent_start) it appends the lead guidance
//     (`bin/toli guidance`: delegate everything, reply short, never wait, use
//     bin/toli and the skills) to the system prompt for that turn only;
//   - every tool call goes through the lead guard (src/harness/lead-guard.ts): the lead
//     may write only toli's records (data/, state/, config/) and may not read
//     projects/; bash (bin/toli bookkeeping) is never blocked; a blocking `wait`
//     is refused, since wakes taken during it queue unread behind the call;
//   - it records what the session is doing (at its prompt, in a turn, inside which
//     tool call, since when) in state/lead/activity.json (src/harness/lead-activity.ts),
//     so doctor and the silent-lead alert can name why its wakes go unread;
//   - every 60 s it asks bin/toli which jobs are due for this machine and, if
//     any are, starts `bin/toli job run-due` as a detached background process:
//     each job runs in its own headless omp, never inside the lead's chat;
//   - on the same tick it takes new results (`bin/toli wake --json`: inbox
//     items such as finished `bin/toli spawn` jawans, worker job results and the
//     weekly prune listing, and local job results), each exactly once, and
//     pushes them into the chat: a new turn when idle, an aside when busy, so a lead blocked in `wait` on its
//     own jobs or subagents reads it at once instead of when the run ends (src/harness/wake-delivery.ts);
//   - a failing bin/toli (e.g. a broken checkout) is reported once per distinct
//     error with a pointer to `bin/toli doctor`, one killed at CLI_TIMEOUT_MS as
//     timed out instead (src/harness/cli-health.ts); the tick
//     keeps retrying quietly, re-registers the session every tick (so a record
//     lost while this session runs comes back), and
//     recovers silently once the CLI works again;
//   - session_shutdown unregisters the session so the OS ticker takes over.
// Headless runs (omp -p: the ticker, the lead service's turns, spawned jawans) and subagent
// sessions load this file too; they must not claim jobs, take results, get the
// lead guidance or the guard, so everything is gated on the main TUI session.
// Two things are not. When the extension loads in any omp that is not a `bin/toli spawn`
// jawan, it puts the lead's build variables (`bin/toli hook lead-build-env`: the cargo shim
// first on PATH, CARGO_BUILD_JOBS, toli's rustc wrapper, and PUPPETEER_EXECUTABLE_PATH at toli's fake-media Chrome
// wrapper) into this process's environment, before any shell or browser starts, so the bash tool and every native
// subagent (omp `task`) build through the heavy-build slots and no browser opens the real camera or microphone. And
// every session watches the subagents it runs: every minute it reads omp's own async-job snapshot and reports each
// running `task` subagent in state/agents/<id>.json, then its end once it stops running (src/records/agents.ts
// SubagentWatch). A native jawan counts as running only on that evidence, never because the lead session that
// started it is still open. Watching marks this omp in state/agent-sessions/<pid>.json; a lead omp without the mark
// predates the watch, and its subagents count while it runs, until it restarts.
import { execFile, execFileSync, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliHealth, CliTimeoutError } from "../../src/harness/cli-health.ts";
import { LeadActivityTracker } from "../../src/harness/lead-activity.ts";
import { guardDecision, isBrief, jawanEnv, ompAction } from "../../src/harness/lead-guard.ts";
import { registerToolRedaction, type ToolResultEvent, type ToolResultPatch } from "../../src/harness/tool-redact.ts";
import { wakeDelivery } from "../../src/harness/wake-delivery.ts";
import {
    AGENT_REPORT_EVERY_MS,
    markWatchingSession,
    runningSubagents,
    SubagentWatch,
} from "../../src/records/agents.ts";

// omp ships no installable type package; declare the surface this file uses.
type Timer = unknown;
type Context = {
    hasUI: boolean;
    cwd: string;
    /** The agent this session runs; subagents (task, advisor) report kind "sub". */
    agent?: { kind: string; id: string };
    /** The session's async jobs (running `task` subagents among them); absent in an older omp. */
    getAsyncJobSnapshot?: () => unknown;
    isIdle(): boolean;
    setInterval(fn: () => unknown, ms: number): Timer;
    ui: { notify(message: string, level: "info" | "warning" | "error"): void };
};
type BeforeAgentStartEvent = { prompt: string; systemPrompt: string[] };
type ToolCallEvent = { toolName: string; input: Record<string, unknown> };
type ToolExecutionEvent = { toolCallId: string; toolName: string };
type ExtensionAPI = {
    on(
        event: "before_agent_start",
        handler: (event: BeforeAgentStartEvent, ctx: Context) => { systemPrompt: string[] } | undefined,
    ): void;
    on(
        event: "tool_call",
        handler: (event: ToolCallEvent, ctx: Context) => { block: true; reason: string } | undefined,
    ): void;
    on(event: "tool_result", handler: (event: ToolResultEvent) => ToolResultPatch | undefined): void;
    on(
        event: "tool_execution_start" | "tool_execution_end",
        handler: (event: ToolExecutionEvent, ctx: Context) => void,
    ): void;
    on(event: string, handler: (event: unknown, ctx: Context) => unknown): void;
    setLabel(label: string): void;
    sendUserMessage(content: string, options?: { deliverAs?: "aside"; attribution?: "agent" | "user" }): unknown;
};

type DueJob = { name: string };
type Wake = { message: string };
type SetupNotice = { notice: string; context: string };

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOLI_BIN = resolve(REPO_ROOT, "bin", "toli");
const TICK_MS = 60_000;
const CLI_TIMEOUT_MS = 20_000;

function runToli(args: string[]): Promise<string> {
    const { promise, resolve: resolvePromise, reject: rejectPromise } = Promise.withResolvers<string>();
    execFile(TOLI_BIN, args, { cwd: REPO_ROOT, timeout: CLI_TIMEOUT_MS }, (error, stdout, stderr) => {
        if (error) {
            const command = `bin/toli ${args.join(" ")}`;
            // execFile kills the child at the timeout and marks the error `killed`: a slow CLI, not a broken one.
            if (error.killed) {
                rejectPromise(new CliTimeoutError(command, CLI_TIMEOUT_MS));
                return;
            }
            const detail = stderr.trim() || error.message;
            rejectPromise(new Error(`${command}: ${detail}`));
            return;
        }
        resolvePromise(stdout);
    });
    return promise;
}

/**
 * Adopt the lead's build variables into this process's environment (see the header). A spawned jawan's supervisor
 * set its own (a live-stack project's without the shim), so it is left alone; a failing CLI leaves it unchanged.
 */
function adoptLeadBuildEnv(): void {
    if (process.env.TOLI_ROLE === "jawan") return;
    try {
        const vars = JSON.parse(
            execFileSync(TOLI_BIN, ["hook", "lead-build-env"], {
                cwd: REPO_ROOT,
                timeout: CLI_TIMEOUT_MS,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }),
        ) as Record<string, string>;
        Object.assign(process.env, vars);
    } catch {
        // A broken CLI is reported by the tick (src/harness/cli-health.ts); builds then run as before.
    }
}

/** Start `bin/toli job run-due` detached: it outlives this session and logs to logs/tick.log. */
function startDueJobs(ctx: Context, names: string[]): void {
    const child = spawn(TOLI_BIN, ["job", "run-due"], { cwd: REPO_ROOT, detached: true, stdio: "ignore" });
    child.on("error", (error) => ctx.ui.notify(`toli could not start scheduled jobs: ${error.message}`, "warning"));
    child.unref();
    ctx.ui.notify(
        `Scheduled job${names.length === 1 ? "" : "s"} started in the background: ${names.join(", ")}`,
        "info",
    );
}

function isMainInteractiveSession(ctx: Context): boolean {
    // Observed on omp 18.13.2: ctx.mode and ctx.sessionModes are not yet set at
    // session_start, so they cannot be used. The TUI main session has hasUI
    // true on a TTY; its subagents and print runs (omp -p) have hasUI false.
    // ACP sessions (no-mistakes gate agents run `omp acp`) have hasUI true but
    // talk over pipes, and gate agents also carry NO_MISTAKES_GATE. Spawned
    // jawans carry TOLI_ROLE=jawan. Per-call contexts also name their agent.
    return (
        ctx.hasUI &&
        process.stdout.isTTY === true &&
        !jawanEnv(process.env) &&
        (ctx.agent === undefined || ctx.agent.kind === "main")
    );
}

export default function toliExtension(pi: ExtensionAPI): void {
    pi.setLabel("toli lead");
    adoptLeadBuildEnv();
    // Set once `bin/toli session start` succeeded; the tick repeats it, so a lost record comes back.
    let registered = false;
    let ticking = false;
    let guidance = "";
    // A brief pasted as the first prompt makes this interactive session a jawan: no guidance, no guard.
    let briefed = false;
    let prompted = false;
    // The told-once setup notice for the lead's first turn; "" when nothing is due.
    let setupContext = "";

    const health = new CliHealth();
    const activity = new LeadActivityTracker(REPO_ROOT, process.pid);
    /** The lead itself: the main interactive session, not one a pasted brief made a jawan. */
    const isLead = (ctx: Context): boolean => !briefed && isMainInteractiveSession(ctx);

    /** Run CLI work; a failure is shown once per distinct error, a success clears it silently. */
    async function guarded(ctx: Context, work: () => Promise<void>): Promise<void> {
        try {
            await work();
            health.succeeded();
        } catch (error) {
            const notice = health.failed(error);
            if (notice !== null) ctx.ui.notify(notice, "warning");
        }
    }

    async function register(): Promise<void> {
        await runToli(["session", "start", "--pid", String(process.pid)]);
        registered = true;
    }

    async function tick(ctx: Context): Promise<void> {
        if (ticking) return;
        ticking = true;
        try {
            await guarded(ctx, async () => {
                // Every tick, not only until it first succeeds: `session start` keeps a live holder, so this is a
                // no-op while the record names this session and re-registers it if the record went missing.
                await register();
                const due = JSON.parse(await runToli(["job", "due", "--json"])) as DueJob[];
                if (due.length > 0)
                    startDueJobs(
                        ctx,
                        due.map((job) => job.name),
                    );
                // Only the session holding the record takes wakes (never a second omp here, never during a headless turn).
                const wake = JSON.parse(await runToli(["wake", "--json", "--pid", String(process.pid)])) as Wake;
                if (wake.message !== "") pi.sendUserMessage(wake.message, wakeDelivery(ctx.isIdle()));
                guidance = (await runToli(["guidance"])).trim();
            });
        } finally {
            ticking = false;
        }
    }

    // Every session watches the subagents it runs (see the header); the session's end ends any still running.
    const watch = new SubagentWatch(REPO_ROOT, process.pid);
    pi.on("session_start", async (_event, ctx) => {
        if (ctx.getAsyncJobSnapshot !== undefined) {
            markWatchingSession(REPO_ROOT, process.pid, new Date());
            ctx.setInterval(
                () => watch.observe(runningSubagents(ctx.getAsyncJobSnapshot?.()), new Date()),
                AGENT_REPORT_EVERY_MS,
            );
        }
        if (!isMainInteractiveSession(ctx)) return;
        await guarded(ctx, async () => {
            await register();
            guidance = (await runToli(["guidance"])).trim();
            const setup = JSON.parse(await runToli(["setup", "notice", "--json"])) as SetupNotice;
            if (setup.notice !== "") {
                ctx.ui.notify(setup.notice, "info");
                setupContext = setup.context;
            }
        });
        activity.opened(new Date());
        ctx.setInterval(() => tick(ctx), TICK_MS);
    });

    pi.on("before_agent_start", (event, ctx) => {
        if (!prompted) {
            prompted = true;
            briefed = isBrief(event.prompt);
        }
        if (briefed || guidance === "" || !isMainInteractiveSession(ctx)) return undefined;
        const extra = setupContext === "" ? [guidance] : [guidance, setupContext];
        setupContext = "";
        return { systemPrompt: [...event.systemPrompt, ...extra] };
    });

    pi.on("tool_call", (event, ctx) => {
        if (!isMainInteractiveSession(ctx)) return undefined;
        const decision = guardDecision(
            { root: REPO_ROOT, cwd: ctx.cwd, jawan: briefed },
            ompAction(event.toolName, event.input),
        );
        return decision.allow ? undefined : { block: true, reason: decision.reason };
    });

    pi.on("agent_start", (_event, ctx) => {
        if (isLead(ctx)) activity.turnStarted(new Date());
    });
    pi.on("tool_execution_start", (event, ctx) => {
        if (isLead(ctx)) activity.toolStarted(event.toolCallId, event.toolName, new Date());
    });
    pi.on("tool_execution_end", (event, ctx) => {
        if (isLead(ctx)) activity.toolEnded(event.toolCallId, new Date());
    });
    pi.on("agent_end", (_event, ctx) => {
        if (isLead(ctx)) activity.idle(new Date());
    });

    // A command's output is masked before omp records it (src/harness/tool-redact.ts; omp's supported tool_result hook).
    registerToolRedaction(pi);

    pi.on("session_shutdown", async () => {
        watch.observe([], new Date());
        if (!registered) return;
        registered = false;
        await runToli(["session", "end", "--pid", String(process.pid)]);
    });
}
