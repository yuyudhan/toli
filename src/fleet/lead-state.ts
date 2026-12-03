// The lead's records (docs/sardars.md): the turn record in state/lead/state.json, the `lead attach` marker, and the
// lock both are read and written under. Shared by the service loop (lead.ts) and its status (lead-service.ts).
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ancestry } from "../core/ancestry.ts";
import { paths } from "../core/paths.ts";
import { recordedPidRuns } from "../core/pid-lock.ts";
import { pidAlive, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import { liveSession } from "../harness/session.ts";

/**
 * The lead's turn record. `pid` is the process running the current turn and `ompPid` the omp it started; both are
 * null between turns. Either being alive means a turn is in progress (an omp left running by a crashed service
 * still counts, so no second turn or attach writes into the same conversation).
 */
export type LeadState = {
    lastTurnAt: string | null;
    lastExit: number | null;
    turns: number;
    sessionFile: string | null;
    pid: number | null;
    ompPid: number | null;
};

/** Written by `lead attach` while its interactive omp runs; the service leaves the conversation alone meanwhile. */
export type LeadAttach = { pid: number; startedAt: string };

const EMPTY_STATE: LeadState = {
    lastTurnAt: null,
    lastExit: null,
    turns: 0,
    sessionFile: null,
    pid: null,
    ompPid: null,
};

export function readLeadState(): LeadState {
    return { ...EMPTY_STATE, ...readJson<Partial<LeadState>>(paths.leadState(), {}) };
}

/**
 * The pid of a headless turn in progress, or null. A recorded pid counts only while it can still be the process the
 * record named (recordedPidRuns): after a reboot the pid in a surviving record usually belongs to another program, or
 * to a thread of one, and must never hold the inbox.
 */
export function turnPid(state: LeadState): number | null {
    const file = paths.leadState();
    if (state.pid !== null && recordedPidRuns(state.pid, file)) return state.pid;
    if (state.ompPid !== null && recordedPidRuns(state.ompPid, file)) return state.ompPid;
    return null;
}

/**
 * Clear a turn record whose processes are gone (a service killed mid-turn, a reboot), so it never reads as a turn in
 * progress; its wake stays in pending.md for the next turn. Returns the line to log, or null when there was none. The
 * caller holds the lead lock.
 */
export function clearDeadTurnLocked(): string | null {
    const state = readLeadState();
    if ((state.pid === null && state.ompPid === null) || turnPid(state) !== null) return null;
    writeJsonAtomic(paths.leadState(), { ...state, pid: null, ompPid: null } satisfies LeadState);
    const omp = state.ompPid === null ? "" : ` (omp pid ${state.ompPid})`;
    return `lead turn record named pid ${state.pid ?? "none"}${omp}, which no longer runs: cleared`;
}

export function leadLock(): string {
    return paths.lock("lead");
}

/**
 * A restart of the lead service asked for while it may run a headless turn (`lead install`, src/fleet/lead-service.ts):
 * the turn's omp and the native jawans it runs live in the service's cgroup (or launchd job) and die with a restart,
 * so the service drains first. No new turn is claimed while one stands. `exit`: the service loop exits once the
 * running turn ends and its manager starts it again (on the reloaded unit); otherwise it stands until `until` while
 * `lead install` waits the turn out itself. A service started after `requestedAt` is that restart: it clears the record.
 */
export type LeadRestart = { requestedAt: string; reason: string; exit: boolean; until: string | null };

function restartPath(): string {
    return join(paths.leadDir(), "restart.json");
}

export function readLeadRestart(): LeadRestart | null {
    return readJson<LeadRestart | null>(restartPath(), null);
}

/** The restart request that keeps the service from claiming a turn at `at`, or null when none stands. */
export function standingRestart(at: Date): LeadRestart | null {
    const request = readLeadRestart();
    if (request === null) return null;
    if (request.exit || (request.until !== null && Date.parse(request.until) > at.getTime())) return request;
    return null;
}

/** Record a restart request; the caller holds the lead lock. */
export function writeLeadRestartLocked(request: LeadRestart): void {
    writeJsonAtomic(restartPath(), request);
}

/** Remove the restart request, or only `request` when given (a newer one stays). The caller holds the lead lock. */
export function clearLeadRestartLocked(request?: LeadRestart): void {
    const current = readLeadRestart();
    if (current === null) return;
    if (request !== undefined && current.requestedAt !== request.requestedAt) return;
    rmSync(restartPath(), { force: true });
}

/** The attach marker when its process is alive; a dead marker is removed. The caller holds the lead lock. */
function liveAttachLocked(): LeadAttach | null {
    const path = paths.leadAttach();
    if (!existsSync(path)) return null;
    const marker = readJson<LeadAttach | null>(path, null);
    if (marker !== null && pidAlive(marker.pid)) return marker;
    rmSync(path, { force: true });
    return null;
}

/** The attach marker's pid when that process is alive; a dead marker is removed. The caller holds the lead lock. */
export function attachPidLocked(): number | null {
    return liveAttachLocked()?.pid ?? null;
}

/** Who holds this machine's inbox: a headless lead turn, the interactive session, or a `lead attach`, and its pid. */
export type InboxHolder = { kind: "headless" | "session" | "attach"; pid: number };

/**
 * The one claim on this machine's inbox (docs/sardars.md "The lead on each machine"), so two Sardars never act on the
 * same items: a headless turn in progress (its pid in state.json), else the live interactive session (session.json),
 * else a `lead attach`. Each counts only while its pid is alive, and whichever starts first holds it: the service
 * starts no turn while a session or attach holds it, however long that session leaves its wakes unread (it may be
 * sitting at a prompt), and a session opened during a turn takes no wake until the turn ends. The caller holds the
 * lead lock, so a turn's claim and a session's take never interleave.
 */
export function inboxHolderLocked(): InboxHolder | null {
    const turn = turnPid(readLeadState());
    if (turn !== null) return { kind: "headless", pid: turn };
    const session = liveSession();
    if (session !== null) return { kind: "session", pid: session.pid };
    const attach = attachPidLocked();
    return attach === null ? null : { kind: "attach", pid: attach };
}

/** An interactive lead open on this machine: the extension-registered session or a `lead attach`, since when. */
export type InteractiveLead = { kind: "session" | "attach"; pid: number; since: string };

/**
 * The interactive lead session this machine has open, if any: the extension-registered session, else `lead attach`.
 * While one is open the service runs no headless turn (inboxHolderLocked), so `since` is when headless turns paused.
 */
export function interactiveLead(): InteractiveLead | null {
    const session = liveSession();
    if (session !== null) return { kind: "session", pid: session.pid, since: session.startedAt };
    const attach = withLock(leadLock(), liveAttachLocked);
    return attach === null ? null : { kind: "attach", pid: attach.pid, since: attach.startedAt };
}

/** The interactive lead session this machine has open, if any: the extension-registered session, else `lead attach`. */
export function interactiveLeadPid(): number | null {
    return interactiveLead()?.pid ?? null;
}

/**
 * The lead session running this command, whose native harness subagents die with it: the first of the interactive
 * session (state/session.json), the `lead attach` omp and a headless turn's omp that is alive and an ancestor of this
 * process; null when none is. A lead no record names (a Claude Code lead) is never mistaken for one that is open.
 */
export function dispatchingSessionPid(): number | null {
    const { ompPid } = readLeadState();
    const candidates = [liveSession()?.pid ?? null, withLock(leadLock(), attachPidLocked), ompPid];
    const live = candidates.filter((pid): pid is number => pid !== null && pidAlive(pid));
    if (live.length === 0) return null;
    const chain = ancestry();
    return live.find((pid) => chain.includes(pid)) ?? null;
}
