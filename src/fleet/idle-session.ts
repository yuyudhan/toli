// A live interactive session that stopped attending (docs/sardars.md "The lead on each machine"): an omp left open
// for days, or one sitting at a prompt, keeps state/session.json alive, and while it does it holds the inbox (no
// headless lead turn runs beside it: src/fleet/lead-state.ts inboxHolderLocked). It counts as attending only while it
// reads its wakes:
// once a wake has stayed unread (unacknowledged) for `lead.idleSessionMinutes` of the session's life, the digest and
// doctor flag it and the tick runs due jobs headless. toli never stops the session itself. A session whose extension
// has not even taken a wake for `lead.silentSessionMinutes` is silent: deaf to its inbox, not merely busy, and the tick
// alerts the coordinator (src/fleet/silent-alert.ts). So is one stalled that long while wakes arrived: blocked in a
// tool call such as `wait` (what it took queues behind the call), or at its prompt with no turn started, as its
// extension records it (src/harness/lead-activity.ts); doctor and the alert then name that cause.
import { hasMachine, loadMachine, type Machine } from "../core/config.ts";
import { repoRoot } from "../core/paths.ts";
import { now, stamp, ToliError } from "../core/util.ts";
import { type LeadActivity, readLeadActivity } from "../harness/lead-activity.ts";
import { liveSession, type SessionFile } from "../harness/session.ts";
import { listResults } from "../jobs/results.ts";
import { ackedThrough } from "../records/acks.ts";
import { listInbox } from "../records/inbox.ts";
import { readLeadState, turnPid } from "./lead-state.ts";

const DEFAULT_IDLE_SESSION_MINUTES = 60;
const DEFAULT_SILENT_SESSION_MINUTES = 20;

/** `lead.<key>` in config/machine.json: a positive number of minutes, else `fallback` when unset. */
function leadMinutes(machine: Machine, key: "idleSessionMinutes" | "silentSessionMinutes", fallback: number): number {
    const raw: unknown = machine.lead?.[key];
    if (raw === undefined) return fallback;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError(`config/machine.json lead.${key} must be a positive number`);
    return raw;
}

/** `lead.idleSessionMinutes`: how long a live session may leave a wake unread before it is flagged as idle. */
export function idleSessionMinutes(machine: Machine): number {
    return leadMinutes(machine, "idleSessionMinutes", DEFAULT_IDLE_SESSION_MINUTES);
}

/** A live session that left wakes unread: since `unreadSince` (the oldest unread item's stamp), over `minutes`. */
export type IdleSession = { pid: number; startedAt: string; unreadSince: string; minutes: number };

/**
 * The live interactive session and, when it has stopped reading its wakes, why: an inbox item or job result still
 * unacknowledged `minutes` after it arrived and after the session registered (a session just opened gets the same
 * time to read what was already waiting). Null when no interactive session is live.
 */
export function sessionPresence(): { session: SessionFile; idle: IdleSession | null } | null {
    const session = liveSession();
    if (session === null) return null;
    const minutes = hasMachine() ? idleSessionMinutes(loadMachine()) : DEFAULT_IDLE_SESSION_MINUTES;
    const cutoff = now().getTime() - minutes * 60_000;
    // An unparsable start (a hand-edited record) counts as long ago, so it never shields the session.
    if (Date.parse(session.startedAt) > cutoff) return { session, idle: null };
    const unread = [
        ...listInbox().filter((item) => item.unseen),
        ...listResults().filter((result) => result.unseen),
    ].map((item) => item.stamp);
    const oldest = unread.toSorted()[0];
    if (oldest === undefined || oldest > stamp(new Date(cutoff))) return { session, idle: null };
    return { session, idle: { pid: session.pid, startedAt: session.startedAt, unreadSince: oldest, minutes } };
}

/** `pid 382655 has left wakes unread since <stamp> (over 60 min)`, as logs, digest and doctor say it. */
export function idleSessionText(idle: IdleSession): string {
    return `pid ${idle.pid} has left wakes unread since ${idle.unreadSince} (over ${idle.minutes} min)`;
}

/**
 * Why a session's wakes go unread, from what its extension recorded: blocked inside a tool call since `since` (`tool`
 * names it, `wait` among them), or at its prompt with no turn started since then (`idle`).
 */
export type SessionStall = { state: "tool" | "idle"; tool: string | null; since: string };

/**
 * A live session not reading its inbox: `waiting` inbox items and job results, the oldest from `waitingSince`,
 * `minutes` ago. With `stall` null its extension was never given them; with a stall they arrived while it was stuck so.
 */
export type SilentSession = {
    pid: number;
    waitingSince: string;
    waiting: number;
    minutes: number;
    stall: SessionStall | null;
};

/** The recorded activity as a stall when it is one that began by `cutoff`; a busy turn is none. */
function stallOf(activity: LeadActivity | null, cutoff: number): SessionStall | null {
    if (activity === null || activity.state === "turn" || Date.parse(activity.since) > cutoff) return null;
    return { state: activity.state, tool: activity.state === "tool" ? activity.tool : null, since: activity.since };
}

/**
 * The live interactive session when it is silent, for `lead.silentSessionMinutes` (default 20) after the oldest item
 * concerned arrived, and after it registered: stalled (above) with unacknowledged items that arrived during the
 * stall, or holding items it was never given (above the user's ack and the session's delivered mark). A session that
 * takes its wakes and is busy in a turn (a long one) is not silent, and neither is one while a headless turn holds the
 * inbox (its wakes wait for that turn). Null otherwise.
 */
export function silentSession(): SilentSession | null {
    const session = liveSession();
    if (session === null || turnPid(readLeadState()) !== null) return null;
    const limit = hasMachine()
        ? leadMinutes(loadMachine(), "silentSessionMinutes", DEFAULT_SILENT_SESSION_MINUTES)
        : DEFAULT_SILENT_SESSION_MINUTES;
    const at = now().getTime();
    const cutoff = at - limit * 60_000;
    if (Date.parse(session.startedAt) > cutoff) return null;
    const old = (stamps: string[]): string[] | null => {
        const sorted = stamps.toSorted();
        const oldest = sorted[0];
        return oldest === undefined || oldest > stamp(new Date(cutoff)) ? null : sorted;
    };
    const stall = stallOf(readLeadActivity(repoRoot(), session.pid), cutoff);
    const stalled =
        stall === null
            ? null
            : old(
                  [...listInbox(), ...listResults()]
                      .filter((item) => item.unseen && item.stamp >= stamp(new Date(stall.since)))
                      .map((item) => item.stamp),
              );
    const inboxGiven = ackedThrough("inboxDelivered");
    const jobsGiven = ackedThrough("jobsDelivered");
    const waiting =
        stalled ??
        old([
            ...listInbox()
                .filter((item) => item.unseen && item.stamp > inboxGiven)
                .map((item) => item.stamp),
            ...listResults()
                .filter((result) => result.unseen && result.stamp > jobsGiven)
                .map((result) => result.stamp),
        ]);
    const oldest = waiting?.[0];
    if (waiting === null || oldest === undefined) return null;
    // A stamp is an ISO time with `-` for `:` and `.`: 2026-11-11T08-33-00-000Z.
    const since = Date.parse(oldest.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, "T$1:$2:$3.$4Z"));
    return {
        pid: session.pid,
        waitingSince: oldest,
        waiting: waiting.length,
        minutes: Math.floor((at - since) / 60_000),
        stall: stalled === null ? null : stall,
    };
}

/**
 * `pid 382655 has taken no wake for 25 min (2 waiting since <stamp>)`, or for a stall `pid 382655 is blocked in a
 * \`wait\` tool call since <time> (2 wakes unread, the oldest 25 min old, since <stamp>)`, as the tick, `lead status`
 * and doctor say it.
 */
export function silentSessionText(silent: SilentSession): string {
    const { pid, stall, waiting, waitingSince, minutes } = silent;
    if (stall === null)
        return `pid ${pid} has taken no wake for ${minutes} min (${waiting} waiting since ${waitingSince})`;
    const unread = `${waiting} wake${waiting === 1 ? "" : "s"} unread, the oldest ${minutes} min old, since ${waitingSince}`;
    const doing =
        stall.state === "tool"
            ? `is blocked in a \`${stall.tool ?? "?"}\` tool call since ${stall.since}`
            : `has started no turn since ${stall.since}`;
    return `pid ${pid} ${doing} (${unread})`;
}

/** What to do about a stall, for doctor and the coordinator's alert. */
export function stallAdvice(stall: SessionStall): string {
    return stall.state === "tool"
        ? "its wakes queue behind that call: end that turn in the session's pane so they run (a lead never blocks in a wait; toli never stops or signals a live session)"
        : "attend the session so its wakes start a turn, or close it so the lead service's headless turns take them (toli never stops or signals a live session)";
}
