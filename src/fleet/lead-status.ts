// `bin/toli lead status [--json]` (docs/sardars.md): the lead service, the interactive session, the last headless
// turn, the last ack and the newer of the two, a turn in progress, the pending wake and a silent session.
import { existsSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { out } from "../core/util.ts";
import { sessionFile } from "../jawans/launch.ts";
import { LEAD_NO_ENV_FILE_WARNING } from "../jobs/unit-flag.ts";
import { lastAckAt } from "../records/acks.ts";
import { type SilentSession, silentSession, silentSessionText } from "./idle-session.ts";
import { type LeadServiceStatus, leadServiceStatus } from "./lead-service.ts";
import { type InteractiveLead, interactiveLead, readLeadState, turnPid } from "./lead-state.ts";
import { silentAlertFor } from "./silent-alert.ts";

export type LeadStatus = LeadServiceStatus & {
    /** The interactive lead session open on this machine (registered by the omp extension, or `lead attach`). */
    interactivePid: number | null;
    /** The lead conversation: the newest session file in state/lead/sessions/. */
    sessionFile: string | null;
    /** The service's headless turns only: a live interactive session never runs one, so its work is not counted here. */
    lastHeadlessTurnAt: string | null;
    lastHeadlessExit: number | null;
    headlessTurns: number;
    /**
     * The interactive lead holding the inbox, and since when: by design the service runs no headless turn while one
     * is open, so a `lastHeadlessTurnAt` older than `since` is that session at work, not a stalled service.
     */
    headlessPausedBy: InteractiveLead | null;
    /**
     * When the newest item a lead acknowledged arrived (`inbox ack` / `job ack` in state/acks.json): the trace an
     * interactive session leaves, which runs no headless turn.
     */
    lastAckAt: string | null;
    /** The newer of `lastHeadlessTurnAt` and `lastAckAt`: when the lead last acted, interactive or headless. */
    lastActivityAt: string | null;
    /** The process running a headless turn right now. */
    turnPid: number | null;
    /** A failed turn's wake text waits in state/lead/pending.md for the next pass. */
    pendingWake: boolean;
    /**
     * The interactive session when it has taken no wake for `lead.silentSessionMinutes`, with the coordinator alerted
     * about it (`alertedTo` null on the coordinator itself) and when; both null before the tick has alerted.
     */
    silent: (SilentSession & { alertedTo: string | null; alertedAt: string | null }) | null;
};

export function leadStatus(): LeadStatus {
    const state = readLeadState();
    const silent = silentSession();
    const alert = silent === null ? null : silentAlertFor(silent);
    const ack = lastAckAt();
    const interactive = interactiveLead();
    return {
        ...leadServiceStatus(),
        interactivePid: interactive?.pid ?? null,
        sessionFile: sessionFile(paths.leadSessionsDir()),
        lastHeadlessTurnAt: state.lastTurnAt,
        lastHeadlessExit: state.lastExit,
        headlessTurns: state.turns,
        headlessPausedBy: interactive,
        lastAckAt: ack,
        lastActivityAt:
            [state.lastTurnAt, ack]
                .filter((at) => at !== null)
                .toSorted()
                .at(-1) ?? null,
        turnPid: turnPid(state),
        pendingWake: existsSync(paths.leadPending()),
        silent: silent === null ? null : { ...silent, alertedTo: alert?.to ?? null, alertedAt: alert?.at ?? null },
    };
}

export function printStatus(status: LeadStatus): void {
    const service = status.installed ? `installed, ${status.running ? "running" : "not running"}` : "not installed";
    out(`service: ${status.scheduler} ${service} (${status.detail})`);
    out(`interactive: ${status.interactivePid === null ? "none" : `pid ${status.interactivePid}`}`);
    out(`conversation: ${status.sessionFile ?? "none yet"}`);
    out(
        status.lastHeadlessTurnAt === null
            ? "last headless turn: none yet"
            : `last headless turn: ${status.lastHeadlessTurnAt}, exit ${status.lastHeadlessExit ?? "?"} (${status.headlessTurns} headless turn${status.headlessTurns === 1 ? "" : "s"})`,
    );
    const paused = status.headlessPausedBy;
    if (paused !== null)
        out(
            `headless turns: paused since ${paused.since}, by design: the interactive ${paused.kind === "session" ? "session" : "lead attach"} (pid ${paused.pid}) holds the inbox and takes the wakes`,
        );
    out(`last ack: ${status.lastAckAt ?? "none yet"}`);
    out(`last activity: ${status.lastActivityAt ?? "none yet"}`);
    if (status.turnPid !== null) out(`turn in progress: pid ${status.turnPid}`);
    out(`pending wake: ${status.pendingWake ? paths.leadPending() : "none"}`);
    if (status.silent !== null) {
        const { alertedTo, alertedAt } = status.silent;
        let alerted = "the next tick raises it";
        if (alertedAt !== null)
            alerted =
                alertedTo === null
                    ? `logged at ${alertedAt} (this is the coordinator: nobody to alert)`
                    : `${alertedTo} alerted at ${alertedAt}`;
        out(`silent: interactive session ${silentSessionText(status.silent)}; ${alerted}`);
    }
    if (!status.installed) out("warn: the lead service is not installed (bin/toli lead install)");
    if (status.lacksNoEnvFile) out(`warn: ${LEAD_NO_ENV_FILE_WARNING}`);
}
