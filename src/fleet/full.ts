// `bin/toli lead full --reason "<why>"`: this machine's lead says it takes no more work (docs/sardars.md "Queues decide
// where work goes"). While full, `pick`, `fleet queues` and the other leads' balancing offers pass it over, whatever
// its queue; it may still offer its own queued work away. The mark is state/lead/full.json, with who set it; it ends at
// `--until`, or on `--clear`. A bare `lead full` only prints the status, as `--status` does: marking takes a reason.
// `lead full --stop` makes it a maintenance STOP: kept across restarts until `--clear`, with who set it; while it
// holds, the lead's prompts and the digest say to start and resume nothing, no jawan or job starts here, and a
// plain mark or `task handback --full` never replaces it.
import { rmSync } from "node:fs";
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, readJson, ToliError, writeJsonAtomic } from "../core/util.ts";

/**
 * Why this machine takes no more work, since when, until when (null: until `lead full --clear`), and who marked it
 * (absent on marks from before toli recorded it). `stop`: a maintenance STOP, and who set it.
 */
export type Full = { reason: string; since: string; until: string | null; by?: string; stop?: { by: string } };

/** A maintenance STOP: a full mark that holds until cleared and names who set it. */
export type Stop = Full & { until: null; stop: { by: string } };

/** How long `task handback --full` marks this machine full. */
export const HANDBACK_FULL_MINUTES = 120;

/** The current mark, or null when there is none or it has run out. */
export function currentFull(): Full | null {
    const full = readJson<Full | null>(paths.leadFull(), null);
    if (full === null || typeof full.reason !== "string") return null;
    if (full.until !== null && Date.parse(full.until) <= now().getTime()) return null;
    return full;
}

/** The maintenance STOP in force, or null. */
export function currentStop(): Stop | null {
    const full = currentFull();
    if (full === null || full.until !== null || typeof full.stop?.by !== "string") return null;
    return { ...full, until: null, stop: { by: full.stop.by } };
}

/**
 * Mark this machine full for `minutes` (null: until cleared), set by `by`. A maintenance STOP in force stays and is
 * returned.
 */
export function setFull(reason: string, minutes: number | null, by: string): Full {
    const stop = currentStop();
    if (stop !== null) return stop;
    const at = now();
    const full: Full = {
        reason,
        since: at.toISOString(),
        until: minutes === null ? null : new Date(at.getTime() + minutes * 60_000).toISOString(),
        by,
    };
    writeJsonAtomic(paths.leadFull(), full);
    return full;
}

/** Set a maintenance STOP until `lead full --clear`; one already in force keeps its `since`. */
export function setStop(reason: string, by: string): Stop {
    const stop: Stop = {
        reason,
        since: currentStop()?.since ?? now().toISOString(),
        until: null,
        stop: { by },
    };
    writeJsonAtomic(paths.leadFull(), stop);
    return stop;
}

/** `maintenance STOP in force since <time>, set by <who>: <reason>`. */
export function stopText(stop: Full & { stop: { by: string } }): string {
    return `maintenance STOP in force since ${stop.since}, set by ${stop.stop.by}: ${stop.reason}`;
}

/** What the lead does while a STOP holds; every prompt and the digest say it. */
export const STOP_RULE =
    "start nothing, resume nothing, push nothing, and dispatch or delegate no queued work; wait for the clear (`bin/toli lead full --clear`)";

/** The lead's instruction while `stop` holds: what it is, then STOP_RULE. */
export function stopInstruction(stop: Stop): string {
    return `${stopText(stop)}. Toli started nothing here at startup and keeps queued runs and due jobs waiting: ${STOP_RULE}.`;
}

/** `30m`, `2h`, or an ISO date or time: when a mark ends (`lead full`, `task defer`). Returns minutes from now. */
export function parseUntil(value: string): number {
    const relative = /^(\d+)([mh])$/.exec(value.trim());
    if (relative) {
        const amount = Number(relative[1]);
        if (amount < 1) throw new ToliError("--until must be in the future");
        return relative[2] === "h" ? amount * 60 : amount;
    }
    const at = Date.parse(value);
    if (Number.isNaN(at)) throw new ToliError('--until takes "30m", "2h" or an ISO time');
    const minutes = (at - now().getTime()) / 60_000;
    if (minutes <= 0) throw new ToliError("--until must be in the future");
    return minutes;
}

/** `bin/toli full` text: `full: <reason> (until <time>)`, or that the machine takes work. */
export function fullText(full: Full | null): string {
    if (full === null) return "not full: this machine takes work";
    if (full.stop !== undefined) return `full: ${stopText({ ...full, stop: full.stop })} (until lead full --clear)`;
    return `full: ${full.reason} (${full.until === null ? "until lead full --clear" : `until ${full.until}`})`;
}

/** `lead full --status` and the digest: fullText plus who set a plain mark, when it was recorded. */
export function fullStatus(full: Full | null): string {
    const text = fullText(full);
    return full === null || full.stop !== undefined || full.by === undefined ? text : `${text}, set by ${full.by}`;
}

/** Set on the omp of the lead service's headless turn (src/fleet/lead.ts): nobody watches that turn. */
export const LEAD_TURN_ENV = "TOLI_LEAD_TURN";

/**
 * Refuse starting a jawan while a maintenance STOP holds, from any session; and from a headless lead turn while this
 * machine is marked full: the mark says it takes no more work (a coordination-only machine says so for good), and an
 * unattended turn acting on a wake, such as an answer recorded for a task, would otherwise start the work here anyway.
 * Short of a STOP the user's own lead is never refused: dispatching on a full machine, as for a task it already holds,
 * stays its call.
 */
export function refuseSpawnWhenFull(action: string): void {
    const stop = currentStop();
    if (stop !== null) throw new ToliError(`refusing to ${action}: ${stopText(stop)}; ${STOP_RULE}`);
    if (process.env[LEAD_TURN_ENV] !== "headless") return;
    const full = currentFull();
    if (full === null) return;
    throw new ToliError(
        `refusing to ${action}: this machine is ${fullText(full)}, so a headless lead turn starts no jawan here. ` +
            'Delegate it to the shortest queue instead: bin/toli delegate <machine> "<title>" --brief <file> (bin/toli fleet queues)',
    );
}

/** Who set a mark when `--by` names no one: this machine's lead. */
export function defaultSetter(): string {
    return hasMachine() ? `${loadMachine().name}'s lead` : "this machine's lead";
}

/**
 * `lead full [--status] [--json] | --reason "..." [--until 30m|2h|<ISO time>] [--by <who>] | --stop [--reason "..."]
 * [--by <who>] | --clear`. A bare `lead full` prints the status and changes nothing.
 */
export function fullCommand(argv: string[]): void {
    const args = new Args(argv, {
        values: ["reason", "until", "by"],
        booleans: ["clear", "status", "json", "stop"],
    });
    args.maxPositional(0);
    if (args.bool("clear")) {
        const stop = currentStop();
        rmSync(paths.leadFull(), { force: true });
        out(
            stop === null
                ? "not full: this machine takes work again"
                : `maintenance STOP cleared (set by ${stop.stop.by} since ${stop.since}); this machine takes work again`,
        );
        return;
    }
    const until = args.str("until");
    const reason = args.str("reason")?.trim();
    const by = args.str("by")?.trim();
    if (
        args.bool("status") ||
        (!args.bool("stop") && reason === undefined && until === undefined && by === undefined)
    ) {
        const full = currentFull();
        if (args.bool("json")) printJson(full);
        else out(fullStatus(full));
        return;
    }
    if (args.bool("stop")) {
        if (until !== undefined) throw new ToliError("--stop holds until lead full --clear; it takes no --until");
        const stop = setStop(reason || "maintenance", by || defaultSetter());
        out(`${stopText(stop)}; it stays across restarts until bin/toli lead full --clear`);
        return;
    }
    const minutes = until === undefined ? null : parseUntil(until);
    if (!reason)
        throw new ToliError(
            'marking this machine full needs --reason "<why>" (bin/toli lead full --reason "<why>" [--until 2h]); a bare lead full only shows the status',
        );
    const full = setFull(reason, minutes, by || defaultSetter());
    if (full.stop !== undefined) {
        out(`${fullText(full)} stays; clear it first (bin/toli lead full --clear)`);
        return;
    }
    out(`${fullStatus(full)}; pick, fleet queues and the other leads' offers pass this machine over`);
}
