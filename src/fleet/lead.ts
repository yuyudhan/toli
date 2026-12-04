// `bin/toli lead`: this machine's lead (docs/sardars.md). One long-lived omp conversation in state/lead/sessions/,
// served by a service (launchd agent, systemd user service or a per-minute crontab line) that runs one headless turn
// per batch of wake items while nothing else holds the inbox (no interactive lead session is open, attended or not),
// and `lead attach` to open it in a terminal.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { Args } from "../core/args.ts";
import { codeRoot, paths } from "../core/paths.ts";
import { now, out, printJson, readJson, ToliError, withLock, writeJsonAtomic, writeTextAtomic } from "../core/util.ts";
import { brokerText, brokerWait } from "../harness/broker.ts";
import { liveSession } from "../harness/session.ts";
import { sessionFile } from "../jawans/launch.ts";
import { AUTH_PROBE_MS, activePause, claimNotice, type LimitPause } from "../jobs/limit-pause.ts";
import { receivingNow } from "../peer/receiving.ts";
import { ensureListener } from "../peer/supervise.ts";
import { addInboxItem } from "../records/inbox.ts";
import { takeWake, wakeFormat, wakeMessage } from "../records/wake.ts";
import { runtimeSuperseded } from "../release/runtime.ts";
import { declineCommand } from "./declines.ts";
import { machineDispatch } from "./dispatch.ts";
import { fullCommand } from "./full.ts";
import { installLeadService, uninstallLeadService } from "./lead-service.ts";
import {
    attachPidLocked,
    clearDeadTurnLocked,
    clearLeadRestartLocked,
    inboxHolderLocked,
    type LeadAttach,
    type LeadState,
    leadLock,
    readLeadRestart,
    readLeadState,
    standingRestart,
    turnPid,
} from "./lead-state.ts";
import { leadStatus, printStatus } from "./lead-status.ts";
import { type Claim, leadModel, logLine, machineName, runTurn, type TurnEnd } from "./lead-turn.ts";
import { balancePass } from "./queues.ts";
import { railCommand } from "./rail.ts";

/** How often the service makes a pass; `TOLI_LEAD_POLL_MS` overrides for tests. */
const POLL_MS = 15_000;
/**
 * How often the service checks the peer listener, on its own timer so a pass busy with a long headless turn never
 * keeps a dead or replaced listener down; `TOLI_LEAD_LISTENER_MS` overrides for tests.
 */
const LISTENER_POLL_MS = 5_000;
/** How often `lead attach` looks again while a headless turn is still running. */
const ATTACH_POLL_MS = 2_000;

/**
 * Claim the next headless turn, or null when there is nothing to do: something else holds the inbox (an interactive
 * session, attended or sitting at a prompt, a `lead attach`, or a turn already running: inboxHolderLocked), or no wake
 * items and no pending text. A turn record whose processes are gone is cleared first, and logged. The wake is taken
 * here, under the lead lock, so two passes never take the same items and a session's `toli wake` never takes them
 * beside this turn; the combined text is written to pending.md before the turn so a turn that fails, or a service
 * that dies mid-turn, leaves it for the next pass. Under `lead.dispatch:
 * "subagents"` the take moves only the headless marks, so the interactive session is still woken by what this turn
 * leaves unacknowledged.
 */
function claimTurn(): Claim | null {
    return withLock(leadLock(), () => {
        const cleared = clearDeadTurnLocked();
        if (cleared !== null) logLine(cleared);
        if (inboxHolderLocked() !== null) return null;
        // A restart is draining the service (`lead install`): no new turn, so none is killed mid-way.
        if (standingRestart(now()) !== null) return null;
        // A peer's batch is being applied: wait until it is all in, so it wakes this lead once.
        if (receivingNow()) return null;
        // omp's auth broker is down: no omp start until its backoff ends, and the wake items stay where they are.
        if (brokerWait() !== null) return null;
        const state = readLeadState();
        const dispatch = machineDispatch();
        // Read before taking: an invalid setting or persona fails this pass without consuming any item.
        const format = wakeFormat();
        const pendingPath = paths.leadPending();
        const pending = existsSync(pendingPath) ? readFileSync(pendingPath, "utf8").trim() : "";
        const fresh = wakeMessage(takeWake(dispatch === "subagents" ? "headless" : "session"), format);
        const wake = [pending, fresh].filter((text) => text !== "").join("\n\n");
        if (wake === "") return null;
        writeTextAtomic(pendingPath, `${wake}\n`);
        writeJsonAtomic(paths.leadState(), { ...state, pid: process.pid, ompPid: null } satisfies LeadState);
        return { wake, resume: sessionFile(paths.leadSessionsDir()), turn: state.turns + 1, dispatch };
    });
}

/**
 * Close the turn record; a successful turn consumed the pending text, a failed one, or one that stopped on a
 * rate/usage limit or a broken login, leaves it for the next pass. A turn omp could not start for its auth broker is
 * no turn: it is not counted, and its wake waits for the broker.
 */
function finishTurn(end: TurnEnd): void {
    withLock(leadLock(), () => {
        const state = readLeadState();
        const counted = end.broker === null;
        writeJsonAtomic(paths.leadState(), {
            lastTurnAt: counted ? now().toISOString() : state.lastTurnAt,
            lastExit: counted ? end.code : state.lastExit,
            turns: counted ? state.turns + 1 : state.turns,
            sessionFile: sessionFile(paths.leadSessionsDir()),
            pid: null,
            ompPid: null,
        } satisfies LeadState);
        if (end.code === 0 && end.limit === null && end.auth === null) rmSync(paths.leadPending(), { force: true });
    });
}

/** The pause's name in its `noticed` list: no job name has parentheses. */
const LEAD_NOTICE = "(lead)";

/**
 * The lead's turns wait for `pause` to end: the first time for this limit or login outage, post one inbox item about it
 * (it reaches the lead with the backlog when the pause ends) and return the one line to log; null when that was done
 * already.
 */
function noticeLeadPause(pause: LimitPause): string | null {
    if (!claimNotice(pause, LEAD_NOTICE)) return null;
    const model = pause.model ?? "its default model";
    if (pause.auth !== undefined) {
        const body = [
            `${pause.harness} on ${model} could not sign in at ${pause.at}: ${pause.error}`,
            `Fix: ${pause.auth.fix}.`,
            `This machine's lead runs no headless turn meanwhile: one turn tries again every ${AUTH_PROBE_MS / 60_000} minutes, and the first that gets through resumes the lead. Wake items stay queued and arrive together in that turn.`,
            "",
            "```text",
            pause.error,
            "```",
        ].join("\n");
        const path = addInboxItem(machineName(), `lead paused: ${pause.harness} sign-in failed`, body);
        return `lead turns paused on a broken login (${pause.harness} ${model}): ${pause.auth.fix}; one turn tries again every ${AUTH_PROBE_MS / 60_000} min; wake items stay queued; notice ${path}`;
    }
    const local = new Date(pause.until).toLocaleString("en-GB", { timeZoneName: "short" });
    const body = [
        `${pause.harness} on ${model} hit a rate/usage limit at ${pause.at} that resets at ${local} (${pause.until}).`,
        "This machine's lead runs no headless turn until then; wake items stay queued and arrive together in one turn after it.",
        "",
        "```text",
        pause.error,
        "```",
    ].join("\n");
    const path = addInboxItem(machineName(), `lead paused until ${pause.until} (rate/usage limit)`, body);
    return `lead turns paused until ${pause.until} (${pause.harness} ${model} limit); wake items stay queued; notice ${path}`;
}

/**
 * One headless turn when one is due; returns the log line for it, or null when the pass had nothing to do. While the
 * lead's model is paused on a rate/usage limit or a broken login (src/jobs/limit-pause.ts) no turn is claimed, so its
 * wake items stay.
 */
async function headlessPass(): Promise<string | null> {
    const paused = activePause("omp", leadModel(), now());
    if (paused !== null) return noticeLeadPause(paused);
    const claim = claimTurn();
    if (claim === null) return null;
    let end: TurnEnd = { code: 1, broker: null, limit: null, auth: null };
    try {
        end = await runTurn(claim);
    } finally {
        finishTurn(end);
    }
    if (end.broker !== null)
        return `lead turn ${claim.turn} not run: ${brokerText(end.broker)}; its wake stays in ${paths.leadPending()}`;
    if (end.auth !== null) {
        const notice = noticeLeadPause(end.auth);
        return `lead turn ${claim.turn} failed to sign in; ${notice ?? `lead turns stay paused on it until ${end.auth.until}`}; its wake stays in ${paths.leadPending()}`;
    }
    if (end.limit?.pause) {
        const notice = noticeLeadPause(end.limit.pause);
        return `lead turn ${claim.turn} hit a rate/usage limit; ${notice ?? `lead turns paused until ${end.limit.pause.until}`}; its wake stays in ${paths.leadPending()}`;
    }
    return end.code === 0 && end.limit === null
        ? `lead turn ${claim.turn} done`
        : `lead turn ${claim.turn} exited ${end.code}${end.limit === null ? "" : " on a rate/usage limit"}; its wake stays in ${paths.leadPending()} for the next pass`;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** One service pass: a headless turn when due, then queue balancing. A failing step is logged, never thrown. */
async function leadPass(): Promise<void> {
    try {
        const line = await headlessPass();
        if (line !== null) logLine(line);
    } catch (error) {
        logLine(`lead turn failed: ${errorText(error)}`);
    }
    try {
        const line = await balancePass();
        if (line !== null) logLine(line);
    } catch (error) {
        logLine(`queue balancing failed: ${errorText(error)}`);
    }
}

function intervalMs(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0)
        throw new ToliError(`${name} must be a positive integer (got "${raw}")`);
    return value;
}

/** One listener check (src/peer/server.ts ensureListener); a failure is logged, never thrown. */
async function listenerPass(): Promise<void> {
    try {
        const line = await ensureListener();
        if (line !== null) logLine(line);
    } catch (error) {
        logLine(`peer listener not started: ${errorText(error)}`);
    }
}

/** Check the listener now, then every `interval` ms (never two checks at once); returns the stop function. */
async function superviseListener(interval: number): Promise<() => void> {
    await listenerPass();
    let checking = false;
    const timer = setInterval(() => {
        if (checking) return;
        checking = true;
        void listenerPass().finally(() => {
            checking = false;
        });
    }, interval);
    return () => clearInterval(timer);
}

/**
 * A restart request that asks this service (started at `startedAt`) to exit, as a log line; null when there is none.
 * The request is cleared, so the service its manager starts next claims turns again. A failure (the lead lock timing
 * out under load) is logged and read as no request: the next pass looks again, and the service never dies of it.
 */
function restartDue(startedAt: number): string | null {
    try {
        return withLock(leadLock(), () => {
            const request = readLeadRestart();
            if (request === null || !request.exit || Date.parse(request.requestedAt) < startedAt) return null;
            clearLeadRestartLocked(request);
            return `a restart was asked for (${request.reason}): exiting after the turn so the service restarts`;
        });
    } catch (error) {
        logLine(`restart check failed: ${errorText(error)}; checking again next pass`);
        return null;
    }
}

/**
 * At start: a restart request made before this service started was for its predecessor, and this is that restart. A
 * failure is logged, not thrown: a request left standing is cleared by restartDue's next pass or the next start.
 */
function clearServedRestart(startedAt: number): void {
    try {
        withLock(leadLock(), () => {
            const request = readLeadRestart();
            if (request !== null && Date.parse(request.requestedAt) < startedAt) clearLeadRestartLocked(request);
        });
    } catch (error) {
        logLine(`clearing a served restart failed: ${errorText(error)}`);
    }
}

/**
 * `lead run [--once]`: the service loop, one pass every poll interval; `--once` makes one pass (the crontab form).
 * The loop imported its code once, so after a pass that saw `self sync` install a newer runtime it exits cleanly and
 * the service manager (launchd KeepAlive, systemd Restart=always) starts it again on that runtime. It exits the same
 * way after a pass when `lead install` asked for a restart while a turn ran (drained: the turn and its native jawans
 * finished first). The long-running form keeps the peer listener up on its own timer, between and during passes.
 */
async function serve(once: boolean): Promise<number> {
    const startedAt = Date.now();
    clearServedRestart(startedAt);
    const interval = intervalMs("TOLI_LEAD_POLL_MS", POLL_MS);
    if (once) {
        await leadPass();
        return 0;
    }
    const listenerInterval = intervalMs("TOLI_LEAD_LISTENER_MS", LISTENER_POLL_MS);
    out(`${now().toISOString()} lead service started on ${codeRoot()}`);
    const stopSupervising = await superviseListener(listenerInterval);
    try {
        for (;;) {
            await leadPass();
            if (runtimeSuperseded()) {
                logLine("a newer runtime is installed: exiting so the service restarts on it");
                return 0;
            }
            const restart = restartDue(startedAt);
            if (restart !== null) {
                logLine(restart);
                return 0;
            }
            await Bun.sleep(interval);
        }
    } finally {
        stopSupervising();
    }
}

type AttachStep = { kind: "attached" } | { kind: "busy" } | { kind: "open"; pid: number };

/** Under the lead lock: refuse a second interactive lead, wait out a headless turn, else write the attach marker. */
function tryAttach(): AttachStep {
    return withLock(leadLock(), () => {
        const open = liveSession()?.pid ?? attachPidLocked();
        if (open !== null) return { kind: "open", pid: open };
        if (turnPid(readLeadState()) !== null) return { kind: "busy" };
        writeJsonAtomic(paths.leadAttach(), { pid: process.pid, startedAt: now().toISOString() } satisfies LeadAttach);
        return { kind: "attached" };
    });
}

/**
 * `lead attach`: open this machine's lead conversation in this terminal. Waits for a headless turn to finish, refuses
 * when an interactive lead is already open elsewhere, and holds the attach marker while omp runs so the service
 * leaves the wakes to this session.
 */
export async function attachLead(): Promise<number> {
    let told = false;
    for (;;) {
        const step = tryAttach();
        if (step.kind === "attached") break;
        if (step.kind === "open") {
            out(
                `the lead is already open in a terminal (pid ${step.pid}); send it words with bin/toli talk ${machineName()} "<words>"`,
            );
            return 1;
        }
        if (!told) {
            out("waiting for the lead's headless turn to finish");
            told = true;
        }
        await Bun.sleep(ATTACH_POLL_MS);
    }
    try {
        const sessions = paths.leadSessionsDir();
        mkdirSync(sessions, { recursive: true });
        const resume = sessionFile(sessions);
        const omp = Bun.which("omp", { PATH: process.env.PATH ?? "" });
        if (omp === null) throw new ToliError("omp not found on PATH");
        const proc = Bun.spawn([omp, "--session-dir", sessions, ...(resume === null ? [] : ["--resume", resume])], {
            cwd: paths.root(),
            env: process.env,
            stdio: ["inherit", "inherit", "inherit"],
        });
        return await proc.exited;
    } finally {
        withLock(leadLock(), () => {
            if (readJson<LeadAttach | null>(paths.leadAttach(), null)?.pid === process.pid)
                rmSync(paths.leadAttach(), { force: true });
        });
    }
}

const USAGE =
    "usage: toli lead install|uninstall|status [--json]|run [--once]|attach|full [--status]|full --reason ... [--until 2h] [--by <who>]|full --stop [--by <who>]|full --clear" +
    "|decline [<project> [--clear]] [--json]|rail [on|off] [--project <p>]... [--json]";

export async function leadCommand(argv: string[]): Promise<number> {
    const [sub, ...rest] = argv;
    if (sub === "full") {
        fullCommand(rest);
        return 0;
    }
    if (sub === "decline") {
        declineCommand(rest);
        return 0;
    }
    if (sub === "rail") {
        railCommand(rest);
        return 0;
    }
    const args = new Args(rest, { booleans: ["json", "once"] });
    args.maxPositional(0);
    switch (sub) {
        case "install":
            installLeadService();
            return 0;
        case "uninstall":
            uninstallLeadService();
            return 0;
        case "status": {
            const status = leadStatus();
            if (args.bool("json")) printJson(status);
            else printStatus(status);
            return 0;
        }
        case "run":
            return await serve(args.bool("once"));
        case "attach":
            return await attachLead();
        default:
            throw new ToliError(USAGE);
    }
}
