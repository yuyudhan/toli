// The tick's log and its passes over the fleet's messages (src/jobs/tick.ts): each minute, and every minute while it
// waits on its job runs.
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { type Machine, pullsItsMessages } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { tryPidLock } from "../core/pid-lock.ts";
import { now } from "../core/util.ts";
import { onOutboxDelivered } from "../fleet/delegate.ts";
import { refreshPeerAddrs } from "../peer/addr-refresh.ts";
import { heartbeatRound } from "../peer/heartbeat.ts";
import { hasIdentity } from "../peer/identity.ts";
import { syncIntroductions } from "../peer/introducer.ts";
import { pullPeers } from "../peer/pull-peers.ts";
import { pullLine } from "../peer/transport-command.ts";
import { deliverOutbox } from "./outbox.ts";
import { pullFleet, pullText } from "./pull.ts";
import { retryThenAlert } from "./pull-peer-retry.ts";
import { Reach } from "./reach.ts";
import type { TickDeadline } from "./tick-deadline.ts";

/** One line of logs/tick.log, stamped with the time. */
export function tickLog(line: string): void {
    mkdirSync(paths.logsDir(), { recursive: true });
    appendFileSync(paths.tickLog(), `${now().toISOString()} ${line}\n`);
}

/** While the tick waits on its job runs, it moves the fleet's messages this often (see keepExchanging). */
const EXCHANGE_EVERY_MS = 60_000;

/**
 * One pass of the fleet's messages: a machine that takes no inbound ssh first pulls what the others queued for it
 * (src/jobs/pull.ts), from all of them at once, then the outbox goes out. Both share one Reach (src/jobs/reach.ts), so
 * a host that failed is tried once per pass and a host that is down is backed off across ticks. A pass that finds
 * another still running (an overlapping cron tick) leaves this round to it.
 */
export async function exchangeMessages(machine: Machine, watch: TickDeadline): Promise<void> {
    const lock = paths.lock("messages");
    if (!tryPidLock(lock)) {
        tickLog("messages: the previous pass is still running; this one is skipped");
        return;
    }
    try {
        const reach = new Reach({ backoff: true });
        try {
            if (pullsItsMessages()) {
                const pulled = await watch.during("messages: fleet pull", () => pullFleet(reach));
                if (pulled === null || pulled.pulled > 0 || pulled.errors.length > 0) tickLog(pullText(pulled));
                for (const error of pulled?.errors ?? []) tickLog(`pull: ${error}`);
            }
            // Every machine pulls from its paired peers over HTTPS, relayed items included: a peer holds what it has
            // for a machine it thinks pull-only, and a relay holds what it carries for every recipient, listener or
            // not, until that recipient pulls (T2775). The heartbeat pings them meanwhile (src/peer/heartbeat.ts).
            if (hasIdentity()) {
                const [reports, changes] = await watch.during("messages: peer pull and heartbeat", () =>
                    Promise.all([
                        pullPeers(),
                        heartbeatRound().catch((error) => [
                            `round failed: ${error instanceof Error ? error.message : String(error)}`,
                        ]),
                    ]),
                );
                for (const report of reports)
                    if (report.applied > 0 || report.relayed !== undefined || report.error !== undefined)
                        tickLog(`peer pull from ${pullLine(report)}`);
                for (const change of changes) tickLog(`heartbeat: ${change}`);
            }
        } catch (error) {
            tickLog(`pull failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // A paired peer none of whose addresses answers is looked for where the mesh VPN and its fleet entry say it is
        // now, at most every 10 minutes; one found there with its pinned key moves, and the user is told (T3116).
        if (hasIdentity())
            try {
                for (const line of await watch.during("messages: peer address refresh", refreshPeerAddrs))
                    tickLog(`peer address: ${line}`);
            } catch (error) {
                tickLog(`peer address refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        // An introducer keeps its introductions current before its outbox goes out: boxes added to the fleet since,
        // a subject's rotated key, pins about to expire (src/peer/introducer.ts; nothing when it introduced nobody).
        if (hasIdentity())
            try {
                for (const line of syncIntroductions()) tickLog(`introduce: ${line}`);
            } catch (error) {
                tickLog(`introduce --sync failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        const outbox = deliverOutbox(machine, onOutboxDelivered, reach);
        if (outbox.delivered > 0) tickLog(`outbox: delivered ${outbox.delivered}`);
        for (const error of outbox.errors) tickLog(`outbox: pending ${error}`);
        // A peer that only pulls is tried over HTTPS too, and only then are the waiting alerts posted.
        for (const note of retryThenAlert(reach)) tickLog(`outbox: ${note}`);
    } finally {
        rmSync(lock, { force: true });
    }
}

/**
 * Wait for `work`, moving the fleet's messages every minute meanwhile. launchd and systemd start no tick while one
 * still runs, so without this a tick waiting on a long job run would hold every pull and delivery until it ended.
 */
export async function keepExchanging(machine: Machine, watch: TickDeadline, work: Promise<void>): Promise<void> {
    let done = false;
    const finished = work.finally(() => {
        done = true;
    });
    while (!done) {
        const { promise: wait, resolve: wake } = Promise.withResolvers<void>();
        const timer = setTimeout(wake, EXCHANGE_EVERY_MS);
        await Promise.race([finished, wait]);
        clearTimeout(timer);
        if (!done) await exchangeMessages(machine, watch);
    }
    await finished;
}
